#!/bin/sh
# Make the data folder writable whatever owner the NAS gave to the bind mount,
# then run the app as the unprivileged "node" user (uid/gid configurable).
set -e
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA_DIR="${DATA_DIR:-/data}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown -R "$PUID:$PGID" "$DATA_DIR" 2>/dev/null || true
  if su-exec "$PUID:$PGID" sh -c "touch '$DATA_DIR/.write-test' && rm -f '$DATA_DIR/.write-test'" 2>/dev/null; then
    exec su-exec "$PUID:$PGID" "$@"
  fi
  echo "[entrypoint] $DATA_DIR is not writable by uid $PUID — running as root instead." >&2
fi
exec "$@"
