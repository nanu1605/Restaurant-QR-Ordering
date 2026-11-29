#!/bin/sh
# shellcheck disable=SC3040 # BusyBox ash, this image's sh, has pipefail
# The restore_command of pitr.sh's replay (docs/DECISIONS.md VPS-43), run by the replaying Postgres
# as the image's postgres (uid 70):
#
#   wal-fetch.sh <folder> <age key> <walfile> <destination>    (restore_command's %f and %p)
#
# pitr.sh downloaded the WAL files the replay may need into <folder>, still encrypted, each kept only
# when the signature in its name was the backup's, and copied the owner's age key to <age key> on a
# tmpfs. This decrypts and decompresses the one Postgres asks for into <destination>, so the replay
# never holds more than that one WAL file decrypted. A file the folder lacks ends with exit 1, as
# Postgres expects when the archive lacks one: the end of the WAL, or a timeline that doesn't exist.
# A file it has but can't decrypt or decompress stops the replay instead (exit 126, which Postgres
# takes as fatal), so a broken file never passes for the end of the WAL. Nothing printed holds a
# value: the lines of a failure go to Postgres's log, which pitr.sh reads.
set -eu -o pipefail

folder=${1-}
key=${2-}
name=${3-}
destination=${4-}
# Only a WAL segment's or a timeline history file's name, as Postgres asks for them.
printf '%s\n' "$name" | grep -qE '^([0-9A-F]{24}|[0-9A-F]{8}\.history)$' || exit 1
[ -f "$folder/$name.zst.age" ] || exit 1
partial=$destination.wal-fetch
if age --decrypt --identity "$key" <"$folder/$name.zst.age" | zstd -dcq >"$partial" &&
  mv -f "$partial" "$destination"; then
  exit 0
fi
# Which of the two it was (VPS-161): the file decrypted and decompressed once more into a pipe
# alone, which writes nothing and keeps none of it, tells a whole file, whose write failed, from one
# that is broken or not of this key. Beside it, the WAL files in the destination's folder (pg_wal)
# and the room left there once the partial file is gone: the room this file had.
rm -f "$partial"
echo "wal-fetch: $name could not be decrypted and decompressed, so the replay stops before it" >&2
place=$(dirname "$destination")
# shellcheck disable=SC2010 # the names Postgres gives the files in pg_wal: no line break among them
held=$(ls "$place" 2>/dev/null | grep -cE '^[0-9A-F]{24}$' || true)
free=$(df -Pk "$place" 2>/dev/null | awk 'NR == 2 { print $4 }' || true)
if age --decrypt --identity "$key" <"$folder/$name.zst.age" 2>/dev/null | zstd -tq 2>/dev/null; then
  echo "wal-fetch: $name decrypts and decompresses whole into a pipe, so writing it to $destination failed: $held WAL files in $place, ${free:-?} KiB free there" >&2
else
  echo "wal-fetch: $name does not decrypt and decompress whole even into a pipe, so the file or the key is at fault: $held WAL files in $place, ${free:-?} KiB free there" >&2
fi
exit 126
