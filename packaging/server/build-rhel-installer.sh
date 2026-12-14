#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
RHEL_DIR="$SCRIPT_DIR/rhel-installer"
STAGE_DIR="/tmp/ongc-rhel-admin-stage"
PAYLOAD_DIR="$STAGE_DIR/payload"
OUT_DIR="${1:-/Users/yeshkochar/Downloads}"

echo "[1/5] Preparing staging directory..."
rm -rf "$PAYLOAD_DIR"
mkdir -p "$STAGE_DIR/wheels" "$PAYLOAD_DIR/app/server"

if [[ ! -f "$STAGE_DIR/python-linux.tar.gz" ]]; then
  echo "Downloading standalone Python 3.11 (x86_64-unknown-linux-gnu)..."
  PY_URL=$(curl -fsSL https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest | python3 -c 'import json,sys; d=json.load(sys.stdin); print([a["browser_download_url"] for a in d["assets"] if "cpython-3.11." in a["name"] and "x86_64-unknown-linux-gnu-install_only.tar.gz" in a["name"] and not a["name"].endswith(".sha256")][0])')
  curl -fsSL -o "$STAGE_DIR/python-linux.tar.gz" "$PY_URL"
fi

if ! ls "$STAGE_DIR/wheels"/*.whl >/dev/null 2>&1; then
  echo "Downloading manylinux2014_x86_64 (RHEL 7.9 compatible) Python wheels..."
  python3 -m pip download \
    --dest "$STAGE_DIR/wheels" \
    --platform manylinux2014_x86_64 \
    --python-version 3.11 \
    --only-binary=:all: \
    "fastapi>=0.110.0" "uvicorn>=0.29.0" "httpx>=0.27.0" "websockets>=12.0" "pydantic>=2.6.0"
fi

echo "[2/5] Unpacking standalone Python and site-packages..."
tar -xzf "$STAGE_DIR/python-linux.tar.gz" -C "$PAYLOAD_DIR"
SITE_PACKAGES="$PAYLOAD_DIR/python/lib/python3.11/site-packages"
mkdir -p "$SITE_PACKAGES"

for whl in "$STAGE_DIR/wheels"/*.whl; do
  unzip -q -o "$whl" -d "$SITE_PACKAGES"
done

find "$PAYLOAD_DIR/python" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true

echo "[3/5] Copying ONGC Infra Control server and frontend files..."
cp "$ROOT_DIR/index.html" "$PAYLOAD_DIR/app/"
cp "$ROOT_DIR/styles.css" "$PAYLOAD_DIR/app/"
cp -R "$ROOT_DIR/assets" "$PAYLOAD_DIR/app/"
cp -R "$ROOT_DIR/src" "$PAYLOAD_DIR/app/"
cp "$ROOT_DIR/server"/*.py "$PAYLOAD_DIR/app/server/"
cp "$ROOT_DIR/server/requirements.txt" "$PAYLOAD_DIR/app/server/"

echo "[4/5] Packaging payload.tar.gz..."
rm -f "$RHEL_DIR/payload.tar.gz"
COPYFILE_DISABLE=1 tar -C "$PAYLOAD_DIR" -czf "$RHEL_DIR/payload.tar.gz" python app

echo "[5/5] Cross-compiling ONGC-Infra-Control-Admin-RHEL79-Setup (linux/amd64)..."
mkdir -p "$OUT_DIR"
(cd "$RHEL_DIR" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o "$OUT_DIR/ONGC-Infra-Control-Admin-RHEL79-Setup" .)
rm -f "$RHEL_DIR/payload.tar.gz"

ls -lh "$OUT_DIR/ONGC-Infra-Control-Admin-RHEL79-Setup"
echo "Done! Single RHEL 7.9 Admin installer saved to: $OUT_DIR/ONGC-Infra-Control-Admin-RHEL79-Setup"
