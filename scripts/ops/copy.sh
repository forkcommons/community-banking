#!/usr/bin/env bash
# Copies one backup to a second machine and checks that it arrived whole. CB_COPY_TO is user@host:/folder.
set -euo pipefail
: "${CB_COPY_TO:?give CB_COPY_TO as user@host:/folder}"
f=$(realpath "$1"); name=$(basename "$f"); host=${CB_COPY_TO%%:*}; folder=${CB_COPY_TO#*:}
[ "$host" != "$CB_COPY_TO" ] || { echo "CB_COPY_TO must be user@host:/folder. A second folder on this machine is not a second machine." >&2; exit 2; }
ssh -o BatchMode=yes "$host" "mkdir -p '$folder'"
scp -q -o BatchMode=yes "$f" "$f.sha256" "$host:$folder/"
ssh -o BatchMode=yes "$host" "cd '$folder' && sha256sum -c --quiet '$name.sha256'"
echo "copied to $host:$folder/$name"
