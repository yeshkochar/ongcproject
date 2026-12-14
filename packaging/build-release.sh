#!/usr/bin/env bash
set -euo pipefail

# Packages:
#   1) dist/ongc-infra-admin.tar.gz  (One-file Admin Docker bundle)
#   2) dist/client/                  (Single-file client executables for RHEL 7.9, macOS, Windows)

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
mkdir -p "${DIST_DIR}/client"

echo "[1/2] Packaging single Admin Docker bundle..."
tar -czf "${DIST_DIR}/ongc-infra-admin.tar.gz" \
  -C "${ROOT_DIR}" \
  index.html styles.css src assets server packaging/server

echo "Created: dist/ongc-infra-admin.tar.gz"

echo "[2/2] Preparing single-file Client Agent executables..."
if command -v go >/dev/null 2>&1; then
  "${ROOT_DIR}/agent/build-all.sh"
  cp "${ROOT_DIR}/agent/dist/"* "${DIST_DIR}/client/"
else
  echo "Note: Go compiler not installed on this Mac — copying universal Python agent fallback."
  echo "Install Go (https://go.dev/dl/) and re-run agent/build-all.sh to produce standalone .exe / RHEL 7.9 binaries."
fi

cp "${ROOT_DIR}/agent/dev_agent.py" "${DIST_DIR}/client/ras-client-universal.py"
ls -lh "${DIST_DIR}" "${DIST_DIR}/client"
