#!/usr/bin/env bash
# Makes the owner user and the app user, and gives them their rights on each database. Run as a database superuser.
# Usage: bash scripts/ops/roles.sh cb_bank cb_cu cb_npo cb_city     Then set passwords with psql "\password <user>".
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
for db in "$@"; do
  psql -q -v ON_ERROR_STOP=1 -v owner="${CB_OWNER:-cb_owner}" -v app="${CB_APP:-cb_app}" -d "$db" -f "$here/roles.sql" > /dev/null
  echo "$db: owner ${CB_OWNER:-cb_owner}, app ${CB_APP:-cb_app}"
done
