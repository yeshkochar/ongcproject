#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/agent"
python3 dev_agent.py --server ws://127.0.0.1:8000/ws/agent "$@"
