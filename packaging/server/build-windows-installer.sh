#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
WIN_DIR="$SCRIPT_DIR/win-installer"
STAGE_DIR="/tmp/ongc-win-admin-stage"
PAYLOAD_DIR="$STAGE_DIR/payload"
OUT_DIR="${1:-/Users/yeshkochar/Downloads}"

echo "[1/5] Preparing staging directory..."
rm -rf "$PAYLOAD_DIR"
mkdir -p "$STAGE_DIR/wheels" "$PAYLOAD_DIR/python/Lib/site-packages" "$PAYLOAD_DIR/app/server"

if [[ ! -f "$STAGE_DIR/python-embed.zip" ]]; then
  echo "Downloading Windows embeddable Python 3.11.9..."
  curl -fsSL -o "$STAGE_DIR/python-embed.zip" \
    "https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip"
fi

if ! ls "$STAGE_DIR/wheels"/*.whl >/dev/null 2>&1; then
  echo "Downloading Windows (win_amd64) Python wheels..."
  python3 -m pip download \
    --dest "$STAGE_DIR/wheels" \
    --platform win_amd64 \
    --python-version 3.11 \
    --only-binary=:all: \
    "fastapi>=0.110.0" "uvicorn>=0.29.0" "httpx>=0.27.0" "websockets>=12.0" "pydantic>=2.6.0"
fi

echo "[2/5] Unpacking Windows embeddable Python and site-packages..."
unzip -q -o "$STAGE_DIR/python-embed.zip" -d "$PAYLOAD_DIR/python"

# Enable site-packages in python311._pth
PTH_FILE="$PAYLOAD_DIR/python/python311._pth"
if [[ -f "$PTH_FILE" ]]; then
  sed -i.bak 's/^#import site/import site/' "$PTH_FILE"
  rm -f "$PTH_FILE.bak"
fi

for whl in "$STAGE_DIR/wheels"/*.whl; do
  unzip -q -o "$whl" -d "$PAYLOAD_DIR/python/Lib/site-packages"
done

# Remove unneeded dist-info/tests if any to keep size compact
find "$PAYLOAD_DIR/python/Lib/site-packages" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true

echo "[3/5] Copying ONGC Infra Control server and frontend files..."
cp "$ROOT_DIR/index.html" "$PAYLOAD_DIR/app/"
cp "$ROOT_DIR/styles.css" "$PAYLOAD_DIR/app/"
cp -R "$ROOT_DIR/assets" "$PAYLOAD_DIR/app/"
cp -R "$ROOT_DIR/src" "$PAYLOAD_DIR/app/"
cp "$ROOT_DIR/server"/*.py "$PAYLOAD_DIR/app/server/"
cp "$ROOT_DIR/server/requirements.txt" "$PAYLOAD_DIR/app/server/"

echo "[4/5] Packaging payload.zip..."
rm -f "$WIN_DIR/payload.zip"
(cd "$PAYLOAD_DIR" && zip -q -r "$WIN_DIR/payload.zip" python app)

echo "[5/5] Cross-compiling ONGC-Infra-Control-Admin-Setup.exe (windows/amd64)..."
mkdir -p "$OUT_DIR"
(cd "$WIN_DIR" && GOOS=windows GOARCH=amd64 go build -ldflags="-s -w" -o "$OUT_DIR/ONGC-Infra-Control-Admin-Setup.exe" .)
rm -f "$WIN_DIR/payload.zip"

ls -lh "$OUT_DIR/ONGC-Infra-Control-Admin-Setup.exe"
echo "Done! Single Windows Admin installer saved to: $OUT_DIR/ONGC-Infra-Control-Admin-Setup.exe"
