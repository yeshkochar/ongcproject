#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/local/go/bin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")"
mkdir -p dist

SERVER_URL="${1:-ws://Yeshs-MacBook-Air-5.local:8000/ws/agent}"
LDFLAGS="-s -w -X main.bakedServerURL=${SERVER_URL}"

if [[ ! -f go.sum ]]; then
  echo "Downloading Go dependencies (go mod tidy)..."
  go mod tidy
fi

echo "Building standalone binaries (baked server: ${SERVER_URL})..."
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -buildvcs=false -ldflags="${LDFLAGS}" -o dist/ongc-agent-rhel79 .
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -buildvcs=false -ldflags="${LDFLAGS}" -o dist/ongc-agent-windows.exe .
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -buildvcs=false -ldflags="${LDFLAGS}" -o dist/ongc-agent-macos .

DOWNLOADS_CLIENTS="/Users/yeshkochar/Downloads/ONGC-Client-Files"
mkdir -p "${DOWNLOADS_CLIENTS}/RHEL-7.9" "${DOWNLOADS_CLIENTS}/Windows" "${DOWNLOADS_CLIENTS}/macOS"
cp dist/ongc-agent-rhel79 "${DOWNLOADS_CLIENTS}/RHEL-7.9/ongc-agent-rhel79"
cp dist/ongc-agent-windows.exe "${DOWNLOADS_CLIENTS}/Windows/ongc-agent-windows.exe"
cp dist/ongc-agent-macos "${DOWNLOADS_CLIENTS}/macOS/ongc-agent-macos"

ls -lh dist/ "${DOWNLOADS_CLIENTS}/RHEL-7.9" "${DOWNLOADS_CLIENTS}/Windows" "${DOWNLOADS_CLIENTS}/macOS"
