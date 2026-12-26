#!/usr/bin/env bash
# Writes one encrypted backup of each database. Run it each hour. See docs/operations.md.
# Needs: CB_BACKUP_DIR, CB_BACKUP_KEY_FILE (a file with a long random line, kept outside the backup folder).
set -euo pipefail
umask 077
: "${CB_BACKUP_DIR:?give CB_BACKUP_DIR}" "${CB_BACKUP_KEY_FILE:?give CB_BACKUP_KEY_FILE}"
[ -s "$CB_BACKUP_KEY_FILE" ] || { echo "The key file is missing or empty." >&2; exit 2; }
# Reads the whole backup, to the last row: gpg must accept the file, and pg_restore must be able to write out every table.
# The dump goes to /dev/null, so no plain copy lands on the disk. (`pg_restore --list` reads only the start, stops early and
# breaks the pipe of a large dump.)
check() { gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$CB_BACKUP_KEY_FILE" --decrypt "$1" | pg_restore -f /dev/null; }
if [ "${1:-}" = --check ]; then check "$2"; exit; fi
mkdir -p "$CB_BACKUP_DIR"
dir=$(realpath "$CB_BACKUP_DIR")
case "$(realpath "$CB_BACKUP_KEY_FILE")" in "$dir"/*) echo "The key must not be in the backup folder." >&2; exit 2 ;; esac
stamp=$(date -u +%Y%m%dT%H%M%SZ)
failed=()
# One database that fails never stops the others. The exit code and the last line say which failed.
for db in ${CB_BACKUP_DBS:-cb_bank cb_cu cb_npo cb_city}; do
  f="$db-$stamp.dump.gpg"
  tmp="$dir/$f.part"
  rm -f "$tmp"
  # Write a temporary file, read all of it back, then give it its real name.
  if pg_dump -Fc -d "$db" | gpg --batch --yes --pinentry-mode loopback --passphrase-file "$CB_BACKUP_KEY_FILE" --symmetric --cipher-algo AES256 -o "$tmp" \
    && check "$tmp" \
    && mv "$tmp" "$dir/$f" && (cd "$dir" && sha256sum "$f" > "$f.sha256"); then
    echo "$dir/$f"
    if [ -n "${CB_COPY_TO:-}" ] && ! bash "$(dirname "$0")/copy.sh" "$dir/$f"; then
      failed+=("$db (the copy to the second machine)")
      bash "$(dirname "$0")/note.sh" "$db" backup false "the copy of $db to the second machine did not work"
    else bash "$(dirname "$0")/note.sh" "$db" backup true; fi
  else
    rm -f "$tmp"
    failed+=("$db")
    bash "$(dirname "$0")/note.sh" "$db" backup false "the backup of $db did not finish"
  fi
done
# Old backups of this script only.
find "$dir" -maxdepth 1 -type f \( -name '*.dump.gpg' -o -name '*.dump.gpg.sha256' \) -mtime "+${CB_BACKUP_KEEP_DAYS:-30}" -delete
if [ ${#failed[@]} -gt 0 ]; then echo "FAILED: ${failed[*]}" >&2; exit 1; fi
