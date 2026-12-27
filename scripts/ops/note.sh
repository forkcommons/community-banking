#!/usr/bin/env bash
# Writes how a backup or a load test went into a database, so that the program can tell the staff. See docs/operations.md.
# Usage: bash scripts/ops/note.sh <database> <backup|load test> <true|false> [words]
# A database that cannot be written to is left out: the program then sees that no good backup came.
psql -X -q -v ON_ERROR_STOP=1 -v kind="$2" -v ok="$3" -v words="${4:-}" -d "$1" > /dev/null <<'SQL' || echo "Could not write the result into $1." >&2
insert into house_backup (kind, ok, what) values (:'kind', :'ok', :'words');
SQL
