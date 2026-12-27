#!/usr/bin/env bash
# Sets up the hourly backup and the daily load test as systemd timers of the user who runs this.
# Usage: bash scripts/ops/install-timers.sh        Then fill in ~/.config/community-banking/backup.env and run it once more.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../.." && pwd)
config="${XDG_CONFIG_HOME:-$HOME/.config}"; units="$config/systemd/user"; settings="$config/community-banking/backup.env"
mkdir -p "$units" "$(dirname "$settings")"
for f in cb-backup.service cb-backup.timer cb-verify.service cb-verify.timer; do
  sed "s|@REPO@|${repo//|/\\|}|g" "$here/$f" > "$units/$f"
done
if [ ! -e "$settings" ]; then
  (umask 077; printf '%s\n' '# CB_BACKUP_DIR=/var/backups/cb' '# CB_BACKUP_KEY_FILE=/root/cb-backup.key' '# CB_COPY_TO=cb@second-machine:/var/backups/cb' > "$settings")
fi
if ! grep -q '^CB_BACKUP_DIR=.' "$settings" || ! grep -q '^CB_BACKUP_KEY_FILE=.' "$settings"; then
  echo "The unit files are in $units. Fill in $settings, then run this again to start the timers."
  exit 0
fi
systemctl --user daemon-reload
systemctl --user enable --now cb-backup.timer cb-verify.timer
echo "The timers run. To keep them running when nobody is signed in: sudo loginctl enable-linger $(id -un)"
