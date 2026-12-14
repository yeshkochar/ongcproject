#!/usr/bin/env bash
set -euo pipefail

# Enrolment script for RHEL 7.9 client nodes
# Usage: sudo ./install-client.sh ws://<SERVER_IP>:8000/ws/agent <AGENT_TOKEN>

SERVER_URL="${1:-}"
AGENT_TOKEN="${2:-}"

if [[ -z "$SERVER_URL" ]]; then
  echo "Usage: sudo $0 <ws://SERVER_IP:8000/ws/agent> [AGENT_TOKEN]"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BINARY_PATH="${SCRIPT_DIR}/../../agent/dist/ras-agent"
SERVICE_PATH="${SCRIPT_DIR}/../../agent/ras-agent.service"

if [[ ! -f "$BINARY_PATH" ]]; then
  echo "Missing static binary at $BINARY_PATH. Run agent/build-rhel79.sh first."
  exit 1
fi

id -u ras-agent >/dev/null 2>&1 || useradd -r -s /sbin/nologin -d /nonexistent ras-agent
install -D -m 0755 "$BINARY_PATH" /usr/local/bin/ras-agent
install -D -m 0644 "$SERVICE_PATH" /etc/systemd/system/ras-agent.service
install -d -m 0750 -o root -g ras-agent /etc/ras-agent

cat <<EOF > /etc/ras-agent/agent.env
RAS_SERVER_URL=${SERVER_URL}
RAS_AGENT_TOKEN=${AGENT_TOKEN}
EOF
chown root:ras-agent /etc/ras-agent/agent.env
chmod 0640 /etc/ras-agent/agent.env

systemctl daemon-reload
systemctl enable --now ras-agent.service
systemctl status ras-agent.service --no-pager
