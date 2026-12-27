# Running the program safely

This is a plan for a machine that holds made-up data now. It is not a claim that a real bank should use it. Nothing here is installed by itself.

## Database users

Two users. `cb_owner` owns the tables. `cb_app` is the user of the running program: it can read and write rows, but it cannot drop or change a table, or switch off the triggers that protect the books.

1. Make the databases (`pnpm practice`, or load a copy).
2. As a database superuser: `bash scripts/ops/roles.sh cb_bank cb_cu cb_npo cb_city`
3. Set passwords in `psql`: `\password cb_owner` and `\password cb_app`.
4. Start the program with `CB_DATABASE_URL="postgresql://cb_app:PASSWORD@localhost/{db}"`.
5. To make new databases or load a copy later, give two more: `CB_ADMIN_URL="postgresql://SUPERUSER:PASSWORD@localhost/postgres"` creates the database and gives it to the owner, and `CB_OWNER_URL` (the same form as in step 4, with `cb_owner`) makes the tables in it. Then run `roles.sh` again.

Outside demo mode the program refuses to start if its database user owns the tables or is a superuser.

## Secret key

`CB_SECRET_KEY` locks tax numbers and phone codes. Keep it outside the database and outside the backups. To change it: stop the program, then
`read -rs CB_SECRET_KEY; read -rs CB_NEW_SECRET_KEY; export CB_SECRET_KEY CB_NEW_SECRET_KEY` (so that no key stays in the history of the shell), then `node scripts/ops/rekey.ts bank cu npo city`. If the program connects as `cb_app`, also set `CB_OWNER_URL` to the owner connection for this one run.
The databases change one after another. Each changes whole or not at all. If the run stops, it says which are done; do not start the program, put the cause right and run it again. Older backups still need the old key, so keep it with them.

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
- Each day: `CB_BACKUP_DIR=/var/backups/cb CB_BACKUP_KEY_FILE=/root/cb-backup.key bash scripts/ops/verify.sh`. It takes one database each day, in turn, loads its newest backup into a new database and checks that it has entries and that the books match. A backup that was never loaded is only a hope. With a file name it checks that file.
- Timers: `bash scripts/ops/install-timers.sh`, run by the user who may read the databases and the key (a key file under `/root` works only when root runs the timers), puts `cb-backup.timer` (each hour) and `cb-verify.timer` (each day) in that user's systemd folder. The first run only writes the files and `~/.config/community-banking/backup.env`; fill that in and run it again to start them. `sudo loginctl enable-linger <user>` keeps them running when nobody is signed in. Read a run with `journalctl --user -u cb-backup`. A database that fails does not stop the others, and the run ends with an error that names it. A file that ends in `.part` is a backup that did not finish.
- Telling the staff: both scripts write how each database went into that database (`scripts/ops/note.sh`). The program looks when it starts, each hour and after a failed sign-in (at most once a minute). A failed run, no good backup for 2 hours (a setting on the safety page), or no good load test for one day more than there are databases (the daily load test takes one database each day; give the program the same `CB_BACKUP_DBS` as the scripts if it is not the four usual ones) becomes a task for the admin and a line on the safety page. Start the program with `CB_BACKUP_CHECK=1` so that a bank that never made a backup is told too; without it, the watch begins with the first backup.

## A new version of the program

There is no upgrade path for an existing database. A new version needs a new database.

## Log outside the database

Set `CB_LOG_DIR`. The program writes every action and every look there, one line each, with the fingerprint of the line before. Make each file append-only, so that the program can add but not change: `chattr +a /var/log/cb/bank.log` (as root, once the file is there). `node scripts/ops/check-log.ts /var/log/cb/*.log` checks the chains. Names and addresses are kept out of these files; the database has them. A letter that staff write leaves only a fingerprint of its title and text there, never the words, so deleting the words after the keep date is complete. The purge empties them in the database, both in the letter and in the record of the action. Other words that staff type into an action, such as a reason or a note, can still be in these files. Write the last fingerprint down each day, or copy the files to the second machine. `check-log.ts --has <fingerprint> <file>` shows whether the noted line is still there; if not, the end was cut off. After a crash or a full disk, the log says that lines were lost or a line was half written.

## Old files and warnings

Each kind of stored paper and file has a keep time, listed on a screen. Two people delete what is past it, and a legal hold stops that. Half of the keep times (10 of 20 kinds) are our own setting. Signs of an attack are checked when the program starts, each hour and at the day close, and become tasks.

## A day without power or without the machine

1. The night before, and each hour, the backups leave the building (the second machine).
2. Print each morning: the list of accounts with balances, the holds and blocks, and the loans due. The reports page saves them.
3. Without power: the branch takes deposits with a two-copy paper slip. It pays out cash only up to a low amount set by the manager, only to a known customer, against the printed list. Every slip has a number.
4. Power back: check the machine, run `prove.ts` on each database, then enter the slips in order, each with a second person, and check the drawer.
5. Machine lost: on the second machine, make the database users, load the newest good backup with `pg_restore`, run `roles.sh` and `prove.ts`, give the secret key, start the program. Enter the work since that backup from the slips and the log.

Try this once a year and write down how long it took.

## Trying the scripts

`node scripts/ops/test-ops.ts` on a test machine makes its own test databases and users, tries every script and removes them again.
