#!/usr/bin/env bash
# Proves a backup: loads it into a new database, runs the tests of the books, and drops that database again.
# Usage: CB_BACKUP_KEY_FILE=... bash scripts/ops/verify.sh <file.dump.gpg>
#        CB_BACKUP_KEY_FILE=... CB_BACKUP_DIR=... bash scripts/ops/verify.sh     Takes one database each day, each in its turn.
set -euo pipefail
: "${CB_BACKUP_KEY_FILE:?give CB_BACKUP_KEY_FILE}"
if [ $# -gt 0 ]; then f=$(realpath "$1"); else
  : "${CB_BACKUP_DIR:?give a file, or CB_BACKUP_DIR}"
  read -ra dbs <<< "${CB_BACKUP_DBS:-cb_bank cb_cu cb_npo cb_city}"
  db_today=${dbs[$(( (${CB_VERIFY_DAY:-$(( $(date -u +%s) / 86400 ))}) % ${#dbs[@]} ))]}
  noted=$db_today
  # However this run ends, the database that was checked hears the result.
  trap 'bash "$(dirname "$0")/note.sh" "$noted" "load test" false "the newest backup of $noted could not be loaded and checked"' EXIT
  newest=$(find "$CB_BACKUP_DIR" -maxdepth 1 -type f -name "$db_today-????????T??????Z.dump.gpg" | sort | tail -1)
  [ -n "$newest" ] || { echo "There is no backup of $db_today." >&2; exit 1; }
  f=$(realpath "$newest")
fi
here=$(cd "$(dirname "$0")" && pwd); db="cb_verify_$$"
(cd "$(dirname "$f")" && sha256sum -c --quiet "$(basename "$f").sha256")
createdb "$db"
trap 'code=$?; dropdb --if-exists "$db"; if [ -n "${noted:-}" ]; then if [ $code = 0 ]; then bash "$here/note.sh" "$noted" "load test" true; else bash "$here/note.sh" "$noted" "load test" false "the newest backup of $noted could not be loaded and checked"; fi; fi' EXIT
gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$CB_BACKUP_KEY_FILE" --decrypt "$f" | pg_restore --no-owner --no-privileges --exit-on-error -d "$db"
env -u CB_DATABASE_URL CB_PREFIX= node "$here/prove.ts" "$db"
