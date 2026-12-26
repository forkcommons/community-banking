#!/usr/bin/env bash
# Copies one backup to a second machine and checks that it arrived whole. CB_COPY_TO is user@host:/folder.
set -euo pipefail
: "${CB_COPY_TO:?give CB_COPY_TO as user@host:/folder}"
f=$(realpath "$1"); name=$(basename "$f"); host=${CB_COPY_TO%%:*}; folder=${CB_COPY_TO#*:}
[ "$host" != "$CB_COPY_TO" ] || { echo "CB_COPY_TO must be user@host:/folder. A second folder on this machine is not a second machine." >&2; exit 2; }
# A second machine that is off or stuck must not hang the hourly run.
opts=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
ssh "${opts[@]}" "$host" "mkdir -p '$folder'"
scp -q "${opts[@]}" "$f" "$f.sha256" "$host:$folder/"
ssh "${opts[@]}" "$host" "cd '$folder' && sha256sum -c --quiet '$name.sha256'"
# Old backups of these scripts only, after the new one arrived whole.
ssh "${opts[@]}" "$host" "find '$folder' -maxdepth 1 -type f \( -name '*.dump.gpg' -o -name '*.dump.gpg.sha256' \) -mtime +${CB_BACKUP_KEEP_DAYS:-30} -delete"
echo "copied to $host:$folder/$name"
