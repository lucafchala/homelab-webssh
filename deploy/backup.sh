#!/usr/bin/env bash
# Back up WebSSH data (SQLite DB, recordings) from the Docker volume.
# The database is copied with SQLite's online backup via the running container,
# so it is consistent even while WebSSH is in use.
#   ./deploy/backup.sh [/path/to/backups]
# Restore: stop the stack, extract the archive into the volume, start again (see docs/INSTALL.md).
# NOTE: secrets in the DB are encrypted with MASTER_KEY — back up your .env (or the key) separately!
set -euo pipefail
DEST="${1:-./backups}"
mkdir -p "$DEST"
umask 077   # the archive holds terminal recordings
STAMP=$(date +%Y%m%d-%H%M%S)
docker exec webssh node --disable-warning=ExperimentalWarning -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/data/webssh.db');
db.exec(\"VACUUM INTO '/tmp/webssh-backup.db'\");
"
OUT="$DEST/webssh-$STAMP.tar.gz"
# Written to .part first: a backup that fails must not count as one, nor push a good one out of the rotation below.
trap 'rm -f "$OUT.part"' EXIT
# Recordings are read in place; copying them to /tmp (a tmpfs) could fill the container's memory.
docker exec webssh sh -c 'set -e
  rm -rf /tmp/wb; mkdir /tmp/wb; mv /tmp/webssh-backup.db /tmp/wb/webssh.db
  trap "rm -rf /tmp/wb" EXIT
  if [ -d /data/recordings ]; then tar -czf - -C /tmp/wb webssh.db -C /data recordings || [ $? = 1 ]; else tar -czf - -C /tmp/wb webssh.db; fi' > "$OUT.part"
gzip -t "$OUT.part"
mv "$OUT.part" "$OUT"
echo "Backup written to $OUT"
if docker exec webssh test -e /data/master.key; then
  echo "NOTE: MASTER_KEY is not set, so the key is in /data/master.key and is NOT in this backup. Keep a copy apart:" >&2
  echo "  docker exec webssh cat /data/master.key" >&2
fi
ls -1t "$DEST"/webssh-*.tar.gz | tail -n +15 | xargs -r rm --   # keep the 14 newest
