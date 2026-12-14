#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
echo "Building static Linux amd64 binary for RHEL 7.9..."
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o dist/ras-agent .
echo "Built: agent/dist/ras-agent"
