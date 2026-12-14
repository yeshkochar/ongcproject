"""
Live local client agent (Python) implementing the exact /ws/agent protocol
for testing on macOS before cross-compiling the Go agent for RHEL 7.9.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import shutil
import socket
import subprocess
import time
from typing import Optional

import websockets

MAX_OUTPUT_BYTES = 64 * 1024


def get_primary_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"


def get_disk_percent() -> Optional[float]:
    try:
        usage = shutil.disk_usage("/")
        return round((usage.used / usage.total) * 100.0, 1)
    except Exception:
        return None


def get_cpu_percent() -> Optional[float]:
    try:
        load1 = os.getloadavg()[0]
        cores = os.cpu_count() or 1
        return round(min(100.0, (load1 / cores) * 100.0), 1)
    except Exception:
        return None


def get_memory_percent() -> Optional[float]:
    if platform.system() == "Darwin":
        try:
            out = subprocess.check_output(["vm_stat"], text=True, timeout=2)
            pages = {}
            for line in out.splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    v = v.strip().rstrip(".")
                    if v.isdigit():
                        pages[k.strip()] = int(v)
            active = pages.get("Pages active", 0) + pages.get("Pages wired down", 0)
            free = pages.get("Pages free", 0) + pages.get("Pages inactive", 0) + pages.get("Pages speculative", 0)
            total = active + free
            if total > 0:
                return round((active / total) * 100.0, 1)
        except Exception:
            return None
    return None


def run_command(command: str, timeout_sec: int = 15) -> dict:
    started = time.monotonic()
    try:
        proc = subprocess.run(
            ["/bin/sh", "-c", command],
            capture_output=True,
            text=True,
            timeout=max(1, timeout_sec),
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "exit_code": proc.returncode,
            "duration_ms": duration_ms,
            "stdout": proc.stdout[:MAX_OUTPUT_BYTES],
            "stderr": proc.stderr[:MAX_OUTPUT_BYTES],
        }
    except subprocess.TimeoutExpired:
        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "exit_code": 124,
            "duration_ms": duration_ms,
            "stdout": "",
            "stderr": f"Command timed out after {timeout_sec}s.",
        }


async def agent_loop(server_url: str, hostname: str, token: str) -> None:
    connect_kwargs = {"additional_headers": {"Authorization": f"Bearer {token}"}} if token else {}
    backoff = 2

    while True:
        try:
            print(f"[agent] Connecting to {server_url} as {hostname}...")
            async with websockets.connect(server_url, **connect_kwargs) as ws:
                backoff = 2
                await ws.send(
                    json.dumps(
                        {
                            "type": "register",
                            "client_id": hostname,
                            "hostname": hostname,
                            "ip": get_primary_ip(),
                            "os_version": f"{platform.system()} {platform.mac_ver()[0] or platform.release()}",
                            "kernel": platform.release(),
                            "agent_version": "ras-agent v1.0.0-py-dev",
                            "cpu_percent": get_cpu_percent(),
                            "memory_percent": get_memory_percent(),
                            "disk_percent": get_disk_percent(),
                        }
                    )
                )
                print(f"[agent] Registered {hostname}")

                async def heartbeat_task() -> None:
                    while True:
                        await asyncio.sleep(5)
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "heartbeat",
                                    "cpu_percent": get_cpu_percent(),
                                    "memory_percent": get_memory_percent(),
                                    "disk_percent": get_disk_percent(),
                                }
                            )
                        )

                hb = asyncio.create_task(heartbeat_task())
                try:
                    async for raw in ws:
                        msg = json.loads(raw)
                        if msg.get("type") == "exec_request":
                            res = await asyncio.to_thread(
                                run_command,
                                msg.get("command", ""),
                                int(msg.get("timeout", 15)),
                            )
                            await ws.send(
                                json.dumps(
                                    {
                                        "type": "exec_result",
                                        "request_id": msg.get("request_id"),
                                        **res,
                                    }
                                )
                            )
                finally:
                    hb.cancel()
        except Exception as exc:
            print(f"[agent] Disconnected ({exc}). Reconnecting in {backoff}s...")
            await asyncio.sleep(backoff)
            backoff = min(30, backoff * 2)


def main() -> None:
    parser = argparse.ArgumentParser(description="Remote Administration System Dev Agent")
    parser.add_argument("--server", default="ws://127.0.0.1:8000/ws/agent")
    parser.add_argument("--name", default=socket.gethostname())
    parser.add_argument("--token", default=os.getenv("RAS_AGENT_TOKEN", ""))
    args = parser.parse_args()
    asyncio.run(agent_loop(args.server, args.name, args.token))


if __name__ == "__main__":
    main()
