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

echo "Building standalone client installers (baked server: ${SERVER_URL})..."
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -buildvcs=false -ldflags="${LDFLAGS}" -o dist/ONGC-Client-RHEL79-Setup .
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -buildvcs=false -ldflags="${LDFLAGS}" -o dist/ONGC-Client-Windows-Setup.exe .
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -buildvcs=false -ldflags="${LDFLAGS}" -o dist/ONGC-Client-macOS-Setup .

DOWNLOADS_CLIENTS="/Users/yeshkochar/Downloads/ONGC-Client-Files"
mkdir -p "${DOWNLOADS_CLIENTS}/RHEL-7.9" "${DOWNLOADS_CLIENTS}/Windows" "${DOWNLOADS_CLIENTS}/macOS"
cp dist/ONGC-Client-RHEL79-Setup "${DOWNLOADS_CLIENTS}/RHEL-7.9/ONGC-Client-RHEL79-Setup"
cp dist/ONGC-Client-Windows-Setup.exe "${DOWNLOADS_CLIENTS}/Windows/ONGC-Client-Windows-Setup.exe"
cp dist/ONGC-Client-macOS-Setup "${DOWNLOADS_CLIENTS}/macOS/ONGC-Client-macOS-Setup"

ls -lh dist/ "${DOWNLOADS_CLIENTS}/RHEL-7.9" "${DOWNLOADS_CLIENTS}/Windows" "${DOWNLOADS_CLIENTS}/macOS"
