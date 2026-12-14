#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if command -v docker >/dev/null 2>&1; then
  COMPOSE_CMD="docker compose"
elif command -v podman-compose >/dev/null 2>&1; then
  COMPOSE_CMD="podman-compose"
else
  echo "Error: Docker Compose or podman-compose is required on the central server."
  exit 1
fi

echo "[1/3] Building and starting Remote Administration System server + Ollama..."
$COMPOSE_CMD up -d --build

echo "[2/3] Pulling qwen3:4b inside Ollama container..."
docker exec ras-ollama ollama pull qwen3:4b || true

echo "[3/3] Server ready at http://$(hostname -I 2>/dev/null | awk '{print $1}' || echo localhost):8000"
echo "Default admin user: ${RAS_ADMIN_USER:-admin} (change RAS_ADMIN_PASSWORD in environment before production use)"
