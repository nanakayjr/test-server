#!/usr/bin/env bash
set -euo pipefail

mkdir -p /data/apps /share/test-server
chown -R appuser:appuser /data/apps /share/test-server || true

export DATA_DIR="${DATA_DIR:-/data}"
export SHARE_DIR="${SHARE_DIR:-/share/test-server}"
export PORT="${PORT:-8099}"
export INGRESS_ONLY="${INGRESS_ONLY:-1}"
export APP_USER="${APP_USER:-appuser}"

exec node /opt/test-server/control-plane/src/index.mjs
