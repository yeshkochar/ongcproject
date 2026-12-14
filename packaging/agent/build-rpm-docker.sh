#!/usr/bin/env bash
set -euo pipefail

# Builds a 1-file RHEL 7.9 .rpm package using Docker (no local rpmbuild needed).
# Output: ~/Downloads/ONGC-Client-Files/RHEL-7.9/ongc-agent-1.0.0-1.x86_64.rpm

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SERVER_URL="${1:-ws://Yeshs-MacBook-Air-5.local:8000/ws/agent}"
AGENT_TOKEN="${2:-}"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: Docker is not installed. Install Docker Desktop for Mac first."
  exit 1
fi

echo "[1/3] Compiling static RHEL 7.9 binary..."
"${ROOT_DIR}/agent/build-all.sh" "${SERVER_URL}"

echo "[2/3] Building .rpm inside Docker..."
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

PKG_DIR="${STAGE_DIR}/ras-agent-1.0.0"
mkdir -p "${PKG_DIR}"
cp "${ROOT_DIR}/agent/dist/ongc-agent-rhel79" "${PKG_DIR}/ras-agent"
cp "${ROOT_DIR}/agent/ras-agent.service" "${PKG_DIR}/ras-agent.service"
tar -czf "${STAGE_DIR}/ras-agent-1.0.0.tar.gz" -C "${STAGE_DIR}" ras-agent-1.0.0
cp "${ROOT_DIR}/packaging/agent/ras-agent.spec" "${STAGE_DIR}/ras-agent.spec"
sed -i '' "s|RAS_SERVER_URL=.*|RAS_SERVER_URL=${SERVER_URL}|g" "${STAGE_DIR}/ras-agent.spec"
sed -i '' "s|RAS_AGENT_TOKEN=.*|RAS_AGENT_TOKEN=${AGENT_TOKEN}|g" "${STAGE_DIR}/ras-agent.spec"

docker run --rm --platform linux/amd64 -v "${STAGE_DIR}:/build" centos:7 bash -c "
  sed -i 's/mirrorlist/#mirrorlist/g;s|#baseurl=http://mirror.centos.org|baseurl=http://vault.centos.org|g' /etc/yum.repos.d/CentOS-*.repo &&
  yum install -y rpm-build &&
  mkdir -p /root/rpmbuild/{SOURCES,SPECS,RPMS} &&
  cp /build/ras-agent-1.0.0.tar.gz /root/rpmbuild/SOURCES/ &&
  cp /build/ras-agent.spec /root/rpmbuild/SPECS/ &&
  rpmbuild -bb /root/rpmbuild/SPECS/ras-agent.spec &&
  cp /root/rpmbuild/RPMS/x86_64/*.rpm /build/
"

mkdir -p /Users/yeshkochar/Downloads/ONGC-Client-Files/RHEL-7.9
cp "${STAGE_DIR}"/*.rpm /Users/yeshkochar/Downloads/ONGC-Client-Files/RHEL-7.9/
echo "[3/3] RPM saved to /Users/yeshkochar/Downloads/ONGC-Client-Files/RHEL-7.9/"
