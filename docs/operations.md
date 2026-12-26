# Running the program safely

This is a plan for a machine that holds made-up data now. It is not a claim that a real bank should use it. Nothing here is installed by itself.

## Database users

Two users. `cb_owner` owns the tables. `cb_app` is the user of the running program: it can read and write rows, but it cannot drop or change a table, or switch off the triggers that protect the books.

1. Make the databases (`pnpm practice`, or load a copy).
2. As a database superuser: `bash scripts/ops/roles.sh cb_bank cb_cu cb_npo cb_city`
3. Set passwords in `psql`: `\password cb_owner` and `\password cb_app`.
4. Start the program with `CB_DATABASE_URL="postgresql://cb_app:PASSWORD@localhost/{db}"`.
5. To make new databases or load a copy later, give `CB_OWNER_URL` the same form with `cb_owner` (it needs the right to create databases), then run `roles.sh` again.

Outside demo mode the program refuses to start if its database user owns the tables or is a superuser.

## Secret key

`CB_SECRET_KEY` locks tax numbers and phone codes. Keep it outside the database and outside the backups. To change it: stop the program, then
`CB_SECRET_KEY=<old> CB_NEW_SECRET_KEY=<new> node scripts/ops/rekey.ts bank cu npo city`
Every secret changes, or none does. Older backups still need the old key, so keep it with them.

## Locked connection (https)

Either of these:

- The program itself: set `CB_TLS_CERT` and `CB_TLS_KEY` to the files of the certificate. Cookies are then sent only over https.
- [Caddy](https://caddyserver.com) in front of it: a `Caddyfile` with `bank.example.org { reverse_proxy 127.0.0.1:4170 }`, and start the program with `CB_HTTPS=1`.

## Locked disk

The database files and the backups must be on an encrypted disk (on Linux: LUKS, chosen when the system is installed). The program cannot do this itself.

## Backups

- Make a key once: `openssl rand -base64 32 > /root/cb-backup.key`, mode 600. Keep a second copy on paper in the vault. Without it no backup can be read.
- Each hour: `CB_BACKUP_DIR=/var/backups/cb CB_BACKUP_KEY_FILE=/root/cb-backup.key CB_COPY_TO=cb@second-machine:/var/backups/cb bash scripts/ops/backup.sh`
- `CB_COPY_TO` must be a second machine, reached with an ssh key.
- Each day: `bash scripts/ops/verify.sh <newest file>`. It loads the backup into a new database and checks the books. A backup that was never loaded is only a hope.
- A systemd timer or a cron line (`5 * * * *`) starts the hourly run. A failed run must send someone a message.

## Log outside the database

Set `CB_LOG_DIR`. The program writes every action and every look there, one line each, with the fingerprint of the line before. Make each file append-only, so that the program can add but not change: `chattr +a /var/log/cb/bank.log` (as root, once the file is there). `node scripts/ops/check-log.ts /var/log/cb/*.log` checks the chains. Write the last fingerprint down each day, or copy the files to the second machine.

## A day without power or without the machine

1. The night before, and each hour, the backups leave the building (the second machine).
2. Print each morning: the list of accounts with balances, the holds and blocks, and the loans due. The reports page saves them.
3. Without power: the branch takes deposits with a two-copy paper slip. It pays out cash only up to a low amount set by the manager, only to a known customer, against the printed list. Every slip has a number.
4. Power back: check the machine, run `prove.ts` on each database, then enter the slips in order, each with a second person, and check the drawer.
5. Machine lost: on the second machine, make the database users, load the newest good backup with `pg_restore`, run `roles.sh` and `prove.ts`, give the secret key, start the program. Enter the work since that backup from the slips and the log.

Try this once a year and write down how long it took.

## Trying the scripts

`node scripts/ops/test-ops.ts` on a test machine makes its own test databases and users, tries every script and removes them again.
