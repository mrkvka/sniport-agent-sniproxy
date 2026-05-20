#!/bin/sh
set -e

echo "sniproxy-sync container starting"
echo "  SYNC_INTERVAL=${SYNC_INTERVAL:-30}s"
echo "  LISTEN_PORT=${LISTEN_PORT:-443}"

exec node /app/sync-daemon.js
