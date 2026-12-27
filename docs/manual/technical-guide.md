# Technical guide

Part of [the manual](README.md), version 0.0.1. All data in the practice databases is made up.

This guide is for system administrators and developers. The program is a prototype. Use it only with made-up data. See also [Running the program safely](../operations.md), [Architecture](../architecture.md) and [How the engine counts](../engine.md).

## Contents

1. [What you need, and what runs where](#1-what-you-need-and-what-runs-where)
2. [Install and first run on Linux](#2-install-and-first-run-on-linux)
3. [Settings](#3-settings)
4. [Databases and database users](#4-databases-and-database-users)
5. [Sign-in](#5-sign-in)
6. [HTTPS](#6-https)
7. [Backups, load tests, timers and restore](#7-backups-load-tests-timers-and-restore)
8. [The outside log](#8-the-outside-log)
9. [Changing the secret key](#9-changing-the-secret-key)
10. [Getting data in and out](#10-getting-data-in-and-out)
11. [The HTTP API in short](#11-the-http-api-in-short)
12. [Tests and checks](#12-tests-and-checks)
13. [Adding or changing an area](#13-adding-or-changing-an-area)
14. [New versions](#14-new-versions)
15. [Troubleshooting](#15-troubleshooting)
16. [Known limits for operators](#16-known-limits-for-operators)

## 1. What you need, and what runs where

| Tool | Version | Used for |
|---|---|---|
| Linux | any current one | the program and the scripts |
| Node | 22.18 or newer (CI uses 24) | runs the TypeScript directly |
| pnpm | 10 (the project names 10.34.9) | packages and commands |
| PostgreSQL | 18 | the data |
| Python | 3.12 or newer, with `uv` | the second check only |
| `openssl` | any | making keys |
| `gpg`, `pg_dump`, `pg_restore`, `psql` | | backups |
| `ssh`, `scp` | | the copy to a second machine |
| systemd | | the backup timers |

What runs where:

- **One Node process.** It serves the API and the built web pages. It listens on `127.0.0.1:4170` unless you change it. Each hour it looks for attack signs and backup problems.
- **PostgreSQL.** There is one database for each institution. The practice databases are `cb_bank`, `cb_cu`, `cb_npo` and `cb_city`.
- **The browser.** It loads the pages from the Node process.
- **Scripts** in `scripts/ops`, run by hand or by timers.
- **The Python checker.** It runs apart from the program and reads a full copy.

Nothing closes the bank day by itself. A manager closes each day in the program.

## 2. Install and first run on Linux

1. Install Node, pnpm and PostgreSQL.
2. Make a PostgreSQL role for your Linux user. It must be able to create databases. Run this in `psql` as a database superuser, with your user name:

   ```sql
   create role your_linux_user login createdb;
   ```

   By default the program connects through the local socket in `/var/run/postgresql`.
3. Get the source. In its folder, install the packages:

   ```
   pnpm install --frozen-lockfile
   ```

4. Make the secret key once and keep it. It locks tax numbers, phone codes and other secret numbers. It must be 64 hex letters.

   ```
   (umask 077; openssl rand -hex 32 > ~/cb-secret.key)
   export CB_SECRET_KEY=$(cat ~/cb-secret.key)
   ```

5. Make the practice data.

   > **Warning:** `pnpm practice` erases the four practice databases `cb_bank`, `cb_cu`, `cb_npo` and `cb_city`, and makes them again. It drops them even while others use them.

   ```
   pnpm practice        # 90 days, about 12 minutes
   pnpm practice 8      # 8 days, about 2 minutes
   ```

6. Build the web pages. The server looks for them when it starts.

   ```
   pnpm build:web
   ```

7. Start the program.

   ```
   pnpm start
   ```

8. Open `http://127.0.0.1:4170/`. The practice institutions are in demo mode. Choose a job to enter, or enter as a customer.

To stop the program, press Ctrl+C. It also stops cleanly on `SIGTERM`.

The repository has no service file for the program itself. Only the backup jobs have timer files. (`pnpm build` is something else: it builds a one-file mock-up into `dist/index.html`.)

## 3. Settings

All settings are environment variables. There is no settings file for the server.

| Name | Meaning | Default | Example |
|---|---|---|---|
| `CB_SECRET_KEY` | Key for stored secrets, 64 lower-case hex letters | none | output of `openssl rand -hex 32` |
| `CB_NEW_SECRET_KEY` | The new key. Only `rekey.ts` reads it | none | output of `openssl rand -hex 32` |
| `CB_DATABASE_URL` | Address of the databases. `{db}` becomes the database name; `{id}` the institution | `postgresql:///{db}?host=/var/run/postgresql` | `postgresql://cb_app:PASSWORD@localhost/{db}` |
| `CB_ADMIN_URL` | Address that can create databases | `postgresql:///postgres?host=/var/run/postgresql` | `postgresql://SUPERUSER:PASSWORD@localhost/postgres` |
| `CB_OWNER_URL` | Address of the table owner. Used to make tables and to change the key | the value of `CB_DATABASE_URL` | `postgresql://cb_owner:PASSWORD@localhost/{db}` |
| `CB_PREFIX` | Start of every database name | `cb_` | `cbnew_` |
| `CB_BANKS` | Institutions that the server opens, with commas | `bank,cu,npo,city` | `bank,cu` |
| `HOST` | Address to listen on | `127.0.0.1` | `127.0.0.1` |
| `PORT` | Port to listen on | `4170` | `4170` |
| `CB_TLS_CERT` | Certificate file. Give it with `CB_TLS_KEY` | none | `/path/to/cert.pem` |
| `CB_TLS_KEY` | Key file of the certificate | none | `/path/to/key.pem` |
| `CB_HTTPS` | `1` when a proxy in front speaks HTTPS. Cookies are then marked secure | not set | `1` |
| `CB_LOG_DIR` | Folder for the outside log | not set, so no outside log | `/var/log/cb` |
| `CB_BACKUP_DIR` | Folder for backups | none, the scripts need it | `/var/backups/cb` |
| `CB_BACKUP_KEY_FILE` | File with the backup passphrase | none, the scripts need it | `/path/to/cb-backup.key` |
| `CB_BACKUP_DBS` | Database names to back up and test, with spaces. The server reads it too | `cb_bank cb_cu cb_npo cb_city` | `cb_bank cb_cu` |
| `CB_BACKUP_KEEP_DAYS` | Age in days after which old backups are deleted | `30` | `60` |
| `CB_BACKUP_CHECK` | `1`: warn even when there was never a backup | not set | `1` |
| `CB_COPY_TO` | Second machine, `user@host:/folder` | not set, so no copy | `cb@bank.example.org:/var/backups/cb` |
| `CB_VERIFY_DAY` | Number that picks the database for the daily test. For testing the script | today's day number | `1` |
| `CB_OWNER` | Name of the owner user that `roles.sh` makes | `cb_owner` | `cb_owner` |
| `CB_APP` | Name of the app user that `roles.sh` makes | `cb_app` | `cb_app` |
| `XDG_CONFIG_HOME` | Where `install-timers.sh` puts its files | `$HOME/.config` | `/home/USER/.config` |

The server reads `CB_BACKUP_DBS` to know how many databases take turns in the load test. If it is not set, the server counts `CB_BANKS`.

## 4. Databases and database users

Database names are `CB_PREFIX` plus the institution name. Only small letters, digits and `_` are allowed.

The safe setup has two database users:

- **`cb_owner`** owns the tables.
- **`cb_app`** is the user of the running program. It can read and write rows. It cannot drop or change a table, or switch off a trigger. It also cannot update or delete ledger entries, ledger lines, loan events or the logs, or delete commands.

Outside demo mode, the server refuses to start if its database user owns the tables or is a superuser.

To set it up:

1. Make the databases (practice data, a loaded copy, or a move from an old system).
2. As a database superuser, run:

   ```
   bash scripts/ops/roles.sh cb_bank cb_cu cb_npo cb_city
   ```

3. In `psql`, set both passwords: `\password cb_owner` and `\password cb_app`.
4. Start the server with `CB_DATABASE_URL="postgresql://cb_app:PASSWORD@localhost/{db}"`.

To make a new database later, also give `CB_ADMIN_URL` and `CB_OWNER_URL`. Then run `roles.sh` on the new database.

## 5. Sign-in

### Demo mode

Each institution has a `demo` flag in its stored configuration (the row `config` in the table `setting`).

- **On:** anyone who can reach the server can enter as a practice person, without a password. The server does not check which database user it has.
- **Off:** staff need a name, a password and a phone code.

The practice data is always made with demo on. A move from an old system makes an institution with demo off. A loaded copy keeps the flag that it had.

**There is no command or screen that turns demo mode off.** Do not put a demo institution where strangers can reach it.

### The first admin

A person with access to the server runs `person.ts`. For a new person, give the job and the full name:

```
node apps/server/src/person.ts <bank> <sign-in name> admin <full name>
```

It needs `CB_SECRET_KEY`, and the database settings of the server. It prints a password and a phone code secret **once**. Put the secret into an authenticator app. The person must choose a new password at the first sign-in.

Jobs are `teller`, `lender`, `manager`, `operations`, `compliance`, `auditor`, `board` and `admin`. Make at least one manager too, because many actions need a second person.

To give an existing person a new password and phone code, leave out the job and the name:

```
node apps/server/src/person.ts <bank> <sign-in name>
```

This also turns the person on again, and removes a lock and their sessions.

### Staff sign-in rules

- A password has at least 12 characters.
- The phone code has six digits and changes every 30 seconds. Each code works once. Keep the server clock right.
- A new staff member: an admin adds the person and sets the first password. A different manager or admin lets the person start. Only that second person sees the phone code.
- A new phone code is an admin action that needs a second person.
- After **five mistakes**, the name is locked for 15 minutes. Then it opens by itself. `person.ts` opens it at once.
- A session ends after 30 minutes without use, and after 10 hours at the latest.
- A vacation lock is different. A manager or admin sets it. Taking it away early needs a second person.

### Customers of online banking

Staff give a customer online banking and a one-time code. Both need a second person. Customers have their own limit on wrong tries (15 minutes wait). Staff can lock online banking. Opening it again needs a second person. A new code resets the customer's name, password and second step.

In demo mode, the pretend text messages show on the screen.

## 6. HTTPS

The server listens with plain HTTP unless you set it up. Pick one way.

**The program itself.** Set both `CB_TLS_CERT` and `CB_TLS_KEY` to the certificate files. Cookies are then sent only over HTTPS.

**A proxy in front.** For [Caddy](https://caddyserver.com), a `Caddyfile` with:

```
bank.example.org { reverse_proxy 127.0.0.1:4170 }
```

Start the program with `CB_HTTPS=1`.

The proxy must pass the original `Host` header. The server refuses every change whose `Origin` host differs from `Host`.

The database files and the backups must be on an encrypted disk. The program cannot do that.

## 7. Backups, load tests, timers and restore

### Make the backup key

```
openssl rand -base64 32 > /path/to/cb-backup.key
chmod 600 /path/to/cb-backup.key
```

The user who runs the backups must be able to read it. Keep it outside the backup folder; the script refuses otherwise. Keep a second copy on paper in a safe place. Without this key no backup can be read. Keep the secret key too, but not inside the backups.

### Back up

```
CB_BACKUP_DIR=/var/backups/cb CB_BACKUP_KEY_FILE=/path/to/cb-backup.key bash scripts/ops/backup.sh
```

For each database the script:

1. dumps it, and encrypts it with AES256 to `<database>-<UTC time>.dump.gpg`;
2. reads the whole file back;
3. writes a `.sha256` file;
4. copies both to `CB_COPY_TO`, if set;
5. writes the result into the database (`house_backup`).

One database that fails does not stop the others. The script then ends with `FAILED:` and the names. A file that ends in `.part` did not finish. Old `.dump.gpg` files are deleted after `CB_BACKUP_KEEP_DAYS`.

### Second machine

Set `CB_COPY_TO=cb@bank.example.org:/var/backups/cb`. It must be another machine, reached with an ssh key without a prompt. The copy is checked there with `sha256sum`. Old backups are deleted there too.

### Load test

```
CB_BACKUP_DIR=/var/backups/cb CB_BACKUP_KEY_FILE=/path/to/cb-backup.key bash scripts/ops/verify.sh
```

It takes one database each day, in turn. It loads the newest backup into a new database `cb_verify_<number>`, checks the books, writes down the result and drops that database. Its user must be able to create databases. With a file name as argument, it checks that file.

### Timers

```
bash scripts/ops/install-timers.sh
```

Run it as the user who can read the databases and the key. The first run writes the unit files and `~/.config/community-banking/backup.env`. Fill in `CB_BACKUP_DIR` and `CB_BACKUP_KEY_FILE` (and `CB_COPY_TO`), then run it again.

- `cb-backup.timer` runs each hour, at minute 5.
- `cb-verify.timer` runs each day at 02:30.
- `sudo loginctl enable-linger <user>` keeps them running when nobody is signed in.
- `journalctl --user -u cb-backup` shows a run.

`node` must be on the path of the timer jobs, because the load test uses it.

### Warnings to staff

A failed run, no good backup for 2 hours (a setting on the safety page), or too long without a good load test makes a task for the admin and a line on the safety page. Set `CB_BACKUP_CHECK=1` so that "never backed up" warns too.

### Restore, step by step

Practise this before you need it.

1. On the new machine, install the tools and **the same version of the program**. Run `pnpm install --frozen-lockfile` and `pnpm build:web`.
2. Get the backup files, the backup key and the secret key.
3. In the backup folder, check each file:

   ```
   sha256sum -c <file>.dump.gpg.sha256
   ```

4. Make an empty database with the right name:

   ```
   createdb cb_bank
   ```

5. Load the newest good backup:

   ```
   gpg --batch --quiet --pinentry-mode loopback --passphrase-file /path/to/cb-backup.key \
     --decrypt <file>.dump.gpg | pg_restore --no-owner --no-privileges --exit-on-error -d cb_bank
   ```

6. Check the books:

   ```
   env -u CB_DATABASE_URL CB_PREFIX= node scripts/ops/prove.ts cb_bank
   ```

7. Do steps 4 to 6 for each database.
8. Run `roles.sh` on all of them, and set the passwords ([section 4](#4-databases-and-database-users)).
9. Start the program with the old `CB_SECRET_KEY`. Sign in once to check it.
10. Enter the work done since that backup again, from paper slips and the outside log.

[Running the program safely](../operations.md) also describes how to work without power.

## 8. The outside log

Set `CB_LOG_DIR`. The server then writes each action and each look to `<folder>/<institution>.log`, apart from the database. Each line is JSON. Its field `prev` is the fingerprint (SHA-256) of the line before.

- Names, addresses and typed words are kept out where the program knows the field. Numbers of customers, accounts and amounts are in.
- A very long input is replaced by its fingerprint.
- New files have mode 600. To let the program add but not change, run as root once the file exists: `chattr +a /var/log/cb/bank.log`.
- If a write fails, the work still happens. The server prints an error. The next good write records how many lines were lost.
- The log is not part of the backup scripts. Copy it to the second machine yourself.

Check the chains:

```
node scripts/ops/check-log.ts /var/log/cb/*.log
```

It prints the number of lines and the last fingerprint. Write that fingerprint down each day. A chain alone cannot show that the end was cut off. This can:

```
node scripts/ops/check-log.ts --has <fingerprint> /var/log/cb/bank.log
```

The exit code is 1 if a chain is broken or the noted line is gone.

## 9. Changing the secret key

> **Warning:** `rekey.ts` does not change everything. It re-locks staff phone codes and the secret columns that are listed for the full copy. From the code, it does **not** re-lock the phone app secrets of online banking customers, so those customers need a new code afterwards. It also does not recompute the stored ID-number fingerprints used to link cash buyers of bank checks.

1. Make a backup. Keep the old key with all older backups.
2. Stop the program.
3. Read both keys without leaving them in the shell history:

   ```
   read -rs CB_SECRET_KEY; read -rs CB_NEW_SECRET_KEY; export CB_SECRET_KEY CB_NEW_SECRET_KEY
   ```

4. With the two database users, set `CB_OWNER_URL`. The app user cannot switch off triggers, so the script fails without it.
5. Give the institution names:

   ```
   node scripts/ops/rekey.ts bank cu npo city
   ```

6. The databases change one after another. Each changes whole or not at all. If the run stops, do not start the program. Fix the cause and run the same command again.
7. Start the program with the new key and check a sign-in.

## 10. Getting data in and out

### Full copy

An admin asks for a full copy in the program, with a reason. A second person says yes. The same admin then saves the file, within one day.

The file is one JSON object per line (format `forkcommons-bank-copy/1`):

- a first line with the format, the bank day and the money rules (whole cents; plus is debit);
- one line `{"table":"…","row":{…}}` for each row;
- a last line with the row counts, the sequence numbers and a SHA-256 fingerprint.

> **Warning:** the copy holds tax numbers and other secret numbers **as open text**. Protect the file.

Passwords, phone codes and sign-in sessions are not in the copy.

### Load a copy

```
node apps/server/src/load.ts <copy.ndjson> <name>
```

It makes a new database `cb_<name>` and stops if it exists. It needs `CB_SECRET_KEY` to lock the secrets again; this can be a different key. It checks the fingerprint, the counts and the books before it keeps any row. If it fails, an empty database stays behind. Drop it before you try again.

Then give people new passwords with `person.ts`, and start the server with `CB_BANKS=<name>`. Customers of online banking need a new code from the staff.

### Move from an old system

```
node apps/server/src/bring.ts <targetId> <folder> [--replace] [--day YYYY-MM-DD]
    [--map-from <bankId>] [--map <file.json>] [--compare <daily.csv>] [--report-to <bankId>]
```

(Type it on one line.) It makes a new database, with demo mode off. The institution is a made-up bank with made-up owners' money and three products: `checking`, `savings` and `cd12`. Try it with the sample files:

```
node apps/server/src/bring.ts moving data/old-system --day 2026-10-01 --compare data/old-system/daily.csv
```

The sample has mistakes on purpose; see [the sample notes](../../data/old-system/README.md).

The folder holds these files, each with a header line:

| File | Needed | Columns (optional ones in brackets) |
|---|---|---|
| `customers.csv` | yes | `id, name, kind, address, tax_last4, since, [tax_number]` |
| `accounts.csv` | yes | `account_id, customer_id, product, opened, [matures], [rate], [interest]` |
| `balances.csv` | yes | `account_id, balance, accrued_interest, as_of` |
| `loans.csv` | no | `loan_id, customer_id, purpose, principal, rate, payments_left, next_due, due_day, autopay_account, [accrued_interest], [days_late], [late_fees], [payment], [place]` |
| `holds.csv` | no | `account_id, amount, until, why` |
| `history.csv` | no | `account_id, day, amount, memo` |
| `daily.csv` | only for `--compare` | `account_id, day, balance, accrued_interest` |

Formats:

- Money is in dollars with up to two decimals. Rates are percent numbers. Days are `YYYY-MM-DD`.
- Customer numbers look like `C-90001`. `kind` is `person`, `business`, `nonprofit` or `government`.
- `as_of` must equal the move day (default `2026-10-01`).
- `due_day` is 1 to 28. `place` is `first`, `junior` or empty.
- `history.csv` rows must be within the year before the move day. They are kept but not posted.

**Column maps.** If the old files use other column names, give `--map <file.json>`. It maps their name to ours, per file:

```json
{ "customers": { "Cust No": "id", "Full Name": "name" } }
```

A list of `{"file": "...", "theirs": "...", "ours": "..."}` works too. `--map-from bank` takes the map saved on the Moving page of that institution.

The report names every failed row. The exit code is 1 if the load or the compare is not OK. `--replace` works only on a database that this loader made.

## 11. The HTTP API in short

**This is not a stable public API.** It serves the program's own web pages. It can change at any time.

- Addresses start with `/api/<institution>/`. `GET /api/banks` lists the institutions.
- Sign in with `POST /api/<institution>/login` and `{"user", "password", "code"}`. In demo mode use `POST /api/<institution>/demo` with `{"role": "teller"}`. The answer sets the cookie `cb_<institution>`.
- **Origin check:** every request that is not `GET` or `HEAD` needs an `Origin` header whose host and port equal the `Host` header.
- Errors come as `{"error": "..."}` with status 400, 401, 403, 404, 409, 429 or 500.
- Money is in whole cents.
- Online banking for customers uses paths under `/api/<institution>/my/`.

**A read.** With the cookie:

```
GET /api/bank/books
```

The answer has `rows` (ledger lines with amounts), `totals`, `proof` (an empty list when the books match) and `sum`.

**A command.** Every change is one request:

```
POST /api/bank/commands
Origin: https://bank.example.org
Content-Type: application/json

{"key": "1b4e28ba-2fa1-4d3b-a3f5-6c3b2f9d8e11", "type": "cash.in",
 "input": {"deposit": "A-00001", "amount": 2500}}
```

`key` is a UUID that you choose. It is the idempotency key: sending the same request again gives the first answer and does nothing twice. The same key with other content gets status 409.

The answer has status 200 and a `status` field. A refusal is also status 200.

**Done:**

```json
{"status": "done", "key": "…", "type": "cash.in", "why": null, "result": {"entry": "…", "receipt": "…"}, "error": null}
```

**Waiting** for a second person (here for `export.make` with `{"why": "…"}`):

```json
{"status": "waiting", "key": "…", "type": "export.make",
 "why": "The copy holds every tax number. It needs a second person.", "result": null, "error": null}
```

A different person with the right job decides:

```
POST /api/bank/commands/<key>/decide
{"yes": true}
```

**Refused** (here `day.close` with a day that is not the bank day):

```json
{"status": "refused", "key": "…", "type": "day.close",
 "error": "The bank's day is <day>. It was closed already, or you have an old page."}
```

A decision can also end in `declined`.

## 12. Tests and checks

| Command | What it does |
|---|---|
| `pnpm typecheck` | Types |
| `pnpm test` | Engine and mock-up tests |
| `pnpm test:server` | Server tests with a real PostgreSQL. They create and replace test databases |
| `node scripts/ops/test-ops.ts` | Tries every operations script. Needs a database superuser. Never run it where real data is |

The Python checker works out the ledger, the loans, the credit lines and the deposit interest again from a full copy. It does not work out bonds, transfers or the parts of shared loans.

```
uv run --project checker python checker/check_copy.py <copy.ndjson> [more copies]
```

The practice run can write copies. It **erases the four practice databases**. Give an existing folder with a full path:

```
mkdir -p "$PWD/copies"
pnpm practice 8 "$PWD/copies"
uv run --project checker python checker/check_copy.py copies/{bank,cu,npo,city}.ndjson
```

Check the loan math on made-up loans:

```
node packages/engine/test/dump.ts loans.json 1500
uv run --locked --project checker python checker/check_loans.py loans.json
```

Check the Python code, inside `checker`:

```
uv run --locked ruff check . && uv run --locked ruff format --check . && uv run --locked pyright
```

`checker/extract_fineract.py <folder with *.feature files> <out.json>` pulls worked examples from the tests of another open source program. See [How the engine counts](../engine.md).

CI does not run when a change touches only documents.

## 13. Adding or changing an area

An area is one part of the work, such as cash or cards. It has its own commands, tables, tests and pages. A new area adds one line to the server list and one to the web list of areas. Money moves only through `post()`. Every change is a command.

Read [How to build one area](../building-areas.md) and [Architecture](../architecture.md).

## 14. New versions

**There is no upgrade path.** A new version needs new databases. There are no migration scripts.

The loader checks only the format name of a copy (`forkcommons-bank-copy/1`). It does **not** check which program version made it. A copy from another version may:

- fail, for example on an unknown table or a required column that is missing; or
- load while dropping columns that the new version does not know, or leaving new columns empty.

This comes from reading the code. It was not tried. Treat a copy as loadable only into the version that made it.

For new practice data with a new version, set `CB_PREFIX=cbnew_` and run `node src/seed.ts --replace 90` in `apps/server`. The old databases stay. Then switch over by renaming.

## 15. Troubleshooting

| Message | Cause | What to do |
|---|---|---|
| `CB_SECRET_KEY must be 64 hex letters` | The key is missing or has the wrong form | Set the saved key |
| `database <id> is empty` | The database has tables but no configuration | Make the data, or load a copy |
| `the program's database user owns the tables` | Demo is off and the server uses a user that is too strong | Run `roles.sh`; connect as `cb_app` |
| `bad database name` | Capital letters or other signs in the name or prefix | Use small letters, digits and `_` |
| `Give both CB_TLS_CERT and CB_TLS_KEY.` | Only one of the two is set | Set both or neither |
| `This erases the four practice databases…` | `seed.ts` ran without `--replace` | Use `pnpm practice` if you want to erase |
| `This request came from another website.` | `Origin` and `Host` differ, often behind a proxy | Pass the original `Host` header |
| `The name, password or code is wrong…` | Wrong entry, locked name, person turned off, or wrong server clock | Wait 15 minutes; check the clock; use `person.ts` |
| `Change your first password before you do anything else.` | First sign-in | Choose a new password |
| `There is no staff member <id>.` | `person.ts` without job and name for an unknown person | Add the job and the name |
| `Too many tries. Wait a minute and try again.` | Too many online banking requests from one address | Wait. Behind a proxy all users share one address |
| `That key was used for something else.` | A command key was used again with other content | Use a new UUID |
| `Something went wrong here. Nothing was changed.` | A server error | Read the server output |
| `This database is not empty.` | A load into a used database | Load into a new name |
| `This is not a copy that we can read.` | Wrong file or format | Use a full copy of the same version |
| `The copy is cut off.` / `The copy was changed or damaged.` | Broken or edited file | Get the copy again |
| `Database “<id>” already exists and was not made by this loader.` | `bring.ts` target is in use | Choose a new name |
| `The key file is missing or empty.` | Backup key not found | Fix `CB_BACKUP_KEY_FILE` |
| `The key must not be in the backup folder.` | Key stored with the backups | Move the key |
| `There is no backup of <database>.` | The load test found no file | Run `backup.sh`; check `CB_BACKUP_DBS` |
| `CB_COPY_TO must be user@host:/folder.` | No host in the value | Name a second machine |
| `The log outside the database could not be written.` | Full disk or wrong rights on `CB_LOG_DIR` | Fix it, then run `check-log.ts` |
| `A notice from <a> to <b> waits.` | A shared-loan notice could not be delivered | Check that both institutions run and their databases answer |

## 16. Known limits for operators

- This is a prototype. The card network, the Federal Reserve, credit bureaus, lists of blocked people and government offices are stand-ins. Text messages and email show only inside the program.
- No outside safety test and no legal review were done.
- Demo mode cannot be turned off by a command. There is no command that makes a new, empty institution with your own name and settings.
- No upgrade path. No service file for the server.
- One server process. The repository has no setup for a second server or a standby database.
- Backups run each hour, so up to an hour of work (more if the second machine copy failed) can be lost.
- The server does not read forwarded client addresses. Behind a proxy, online banking limits count all visitors as one address.
- Anyone who knows a staff sign-in name can lock it for 15 minutes with five wrong tries.
- Changing the secret key is not complete ([section 9](#9-changing-the-secret-key)).
- With the web development server (`apps/web/vite.config.js`), changes are likely refused by the origin check, because the proxy rewrites `Host`. Use the built pages.
- Disk encryption, firewall, system updates and time sync are your task.
