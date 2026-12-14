#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/server"
echo "Starting Remote Administration System server on http://localhost:8000 ..."
python3 -m uvicorn main:app --host 0.0.0.0 --port 8000 --reload
