#!/usr/bin/env bash
# Proves a backup: loads it into a new database, runs the tests of the books, and drops that database again.
# Usage: CB_BACKUP_KEY_FILE=... bash scripts/ops/verify.sh <file.dump.gpg>
set -euo pipefail
: "${CB_BACKUP_KEY_FILE:?give CB_BACKUP_KEY_FILE}"
f=$(realpath "$1"); here=$(cd "$(dirname "$0")" && pwd); db="cb_verify_$$"
(cd "$(dirname "$f")" && sha256sum -c --quiet "$(basename "$f").sha256")
createdb "$db"
trap 'dropdb --if-exists "$db"' EXIT
gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$CB_BACKUP_KEY_FILE" --decrypt "$f" | pg_restore --no-owner --no-privileges --exit-on-error -d "$db"
env -u CB_DATABASE_URL CB_PREFIX= node "$here/prove.ts" "$db"
