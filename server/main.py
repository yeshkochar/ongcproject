"""
Remote Administration System — Central FastAPI Server.

Serves:
  - Netdata-style Web UI static files at /
  - REST API at /api/*
  - Admin WebSocket stream at /ws/admin
  - Client Agent WebSocket hub at /ws/agent
"""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from auth import (
    SESSION_COOKIE_NAME,
    SESSION_TTL_SECONDS,
    create_session_token,
    hash_password,
    verify_password,
    verify_session_token,
)
from db import Database, utc_now_iso
from llm import OLLAMA_MODEL, check_ollama_available, translate_request
from safety import assess_command

PROJECT_ROOT = Path(__file__).resolve().parent.parent
AGENT_TOKEN = os.getenv("RAS_AGENT_TOKEN", "")
ADMIN_USER = os.getenv("RAS_ADMIN_USER", "admin")
ADMIN_PASSWORD = os.getenv("RAS_ADMIN_PASSWORD", "admin123")
HEARTBEAT_TIMEOUT_SEC = int(os.getenv("RAS_HEARTBEAT_TIMEOUT_SEC", "30"))
EXEC_TIMEOUT_SEC = int(os.getenv("RAS_EXEC_TIMEOUT_SEC", "15"))

db = Database()


def require_admin(request: Request) -> Dict[str, Any]:
    token = request.cookies.get(SESSION_COOKIE_NAME)
    session = verify_session_token(token)
    if not session:
        raise HTTPException(status_code=401, detail="Authentication required.")
    return session


class ConnectionHub:
    def __init__(self) -> None:
        self.admin_sockets: Set[WebSocket] = set()
        self.agent_sockets: Dict[str, WebSocket] = {}
        self.agent_last_seen_mono: Dict[str, float] = {}
        self.pending_exec_futures: Dict[str, asyncio.Future] = {}
        self.pending_batches: Dict[str, Dict[str, Any]] = {}

    async def broadcast_admin(self, payload: Dict[str, Any]) -> None:
        stale: List[WebSocket] = []
        message = json.dumps(payload)
        for ws in list(self.admin_sockets):
            try:
                await ws.send_text(message)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.admin_sockets.discard(ws)

    async def dispatch_to_agent(
        self, client_id: str, exec_id: str, command: str, timeout_sec: int = EXEC_TIMEOUT_SEC
    ) -> Dict[str, Any]:
        ws = self.agent_sockets.get(client_id)
        if not ws:
            return {
                "status": "offline",
                "exit_code": None,
                "duration_ms": 0,
                "stdout": "",
                "stderr": "Client agent WebSocket is not connected.",
            }

        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        self.pending_exec_futures[exec_id] = fut

        started = time.monotonic()
        try:
            await ws.send_text(
                json.dumps(
                    {
                        "type": "exec_request",
                        "request_id": exec_id,
                        "command": command,
                        "timeout": timeout_sec,
                    }
                )
            )
            result = await asyncio.wait_for(fut, timeout=timeout_sec + 2)
            return result
        except asyncio.TimeoutError:
            elapsed = int((time.monotonic() - started) * 1000)
            return {
                "status": "failed",
                "exit_code": -1,
                "duration_ms": elapsed,
                "stdout": "",
                "stderr": f"Agent execution timed out after {timeout_sec}s.",
            }
        except Exception as exc:
            elapsed = int((time.monotonic() - started) * 1000)
            return {
                "status": "failed",
                "exit_code": -1,
                "duration_ms": elapsed,
                "stdout": "",
                "stderr": str(exc),
            }
        finally:
            self.pending_exec_futures.pop(exec_id, None)


hub = ConnectionHub()


async def _evaluate_client_alerts(client: Dict[str, Any]) -> None:
    thresholds = db.get_thresholds()
    cid = client["id"]
    host = client["hostname"]

    if client.get("status") != "online":
        alert = db.sync_metric_alert(
            client_id=cid,
            client_hostname=host,
            metric="connectivity",
            active=True,
            severity="critical",
            description=f"{host} is offline (missed heartbeat).",
        )
        if alert:
            await hub.broadcast_admin({"type": "alert_updated", "alert": alert})
        return

    resolved_conn = db.sync_metric_alert(
        client_id=cid,
        client_hostname=host,
        metric="connectivity",
        active=False,
        severity="critical",
        description="",
    )
    if resolved_conn:
        await hub.broadcast_admin({"type": "alert_updated", "alert": resolved_conn})

    cpu = client.get("cpu_percent")
    if isinstance(cpu, (int, float)):
        a = db.sync_metric_alert(
            client_id=cid,
            client_hostname=host,
            metric="cpu",
            active=cpu >= thresholds["cpu_warning"],
            severity="warning",
            description=f"CPU utilisation at {cpu}% (threshold {thresholds['cpu_warning']}%).",
        )
        if a:
            await hub.broadcast_admin({"type": "alert_updated", "alert": a})

    mem = client.get("memory_percent")
    if isinstance(mem, (int, float)):
        a = db.sync_metric_alert(
            client_id=cid,
            client_hostname=host,
            metric="memory",
            active=mem >= thresholds["ram_warning"],
            severity="warning",
            description=f"Memory utilisation at {mem}% (threshold {thresholds['ram_warning']}%).",
        )
        if a:
            await hub.broadcast_admin({"type": "alert_updated", "alert": a})

    disk = client.get("disk_percent")
    if isinstance(disk, (int, float)):
        if disk >= thresholds["disk_critical"]:
            sev = "critical"
            active = True
            desc = f"Disk utilisation critical at {disk}% (threshold {thresholds['disk_critical']}%)."
        elif disk >= thresholds["disk_warning"]:
            sev = "warning"
            active = True
            desc = f"Disk utilisation high at {disk}% (threshold {thresholds['disk_warning']}%)."
        else:
            sev = "warning"
            active = False
            desc = ""
        a = db.sync_metric_alert(
            client_id=cid,
            client_hostname=host,
            metric="disk",
            active=active,
            severity=sev,
            description=desc,
        )
        if a:
            await hub.broadcast_admin({"type": "alert_updated", "alert": a})


async def heartbeat_watchdog() -> None:
    while True:
        await asyncio.sleep(5)
        now = time.monotonic()
        timeout_sec = db.get_thresholds().get("heartbeat_timeout", HEARTBEAT_TIMEOUT_SEC)
        for client_id, last_mono in list(hub.agent_last_seen_mono.items()):
            if now - last_mono > timeout_sec:
                hub.agent_last_seen_mono.pop(client_id, None)
                ws = hub.agent_sockets.pop(client_id, None)
                if ws:
                    try:
                        await ws.close()
                    except Exception:
                        pass
                updated = db.mark_client_offline(client_id)
                if updated:
                    db.append_audit_event("client_timeout", "system", client_id=client_id)
                    await _evaluate_client_alerts(updated)
                    await hub.broadcast_admin({"type": "client_status", "client": updated})


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.ensure_user(ADMIN_USER, hash_password(ADMIN_PASSWORD), role="admin")
    db.mark_all_clients_offline()
    watchdog_task = asyncio.create_task(heartbeat_watchdog())
    try:
        yield
    finally:
        watchdog_task.cancel()


app = FastAPI(title="Remote Administration System", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class LoginBody(BaseModel):
    username: str = Field(..., min_length=1, max_length=128)
    password: str = Field(..., min_length=1, max_length=256)


class SubmitRequestBody(BaseModel):
    client_ids: Optional[List[str]] = None
    client_id: Optional[str] = None
    request_text: str = Field(..., min_length=1, max_length=1000)


class ApproveRequestBody(BaseModel):
    command: Optional[str] = Field(default=None, max_length=1000)


async def _execute_for_targets(
    *,
    targets: List[Dict[str, Any]],
    request_text: str,
    action: str,
    command: str,
    risk_level: str,
    admin_user: str = "admin",
    approved_by: Optional[str] = None,
    existing_request_ids: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    results: List[Dict[str, Any]] = []

    for client in targets:
        req_id = (existing_request_ids or {}).get(client["id"]) or f"req-{uuid.uuid4().hex[:8]}"
        if client["status"] != "online" or client["id"] not in hub.agent_sockets:
            summary = "Client offline — request not dispatched."
            if existing_request_ids and client["id"] in existing_request_ids:
                entry = db.update_request_result(
                    req_id,
                    status="offline",
                    approved_by=approved_by,
                    result_summary=summary,
                )
            else:
                entry = db.create_request(
                    {
                        "id": req_id,
                        "timestamp": utc_now_iso(),
                        "admin": admin_user,
                        "client_id": client["id"],
                        "client_hostname": client["hostname"],
                        "client_ip": client["ip"],
                        "request_text": request_text,
                        "action": action,
                        "generated_command": command,
                        "risk_level": risk_level,
                        "status": "offline",
                        "approved_by": approved_by,
                        "result_summary": summary,
                    }
                )
            await hub.broadcast_admin({"type": "history_appended", "entry": entry})
            results.append(
                {
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "status": "offline",
                    "risk_level": risk_level,
                    "generated_command": command,
                    "summary": summary,
                    "stdout": "",
                    "stderr": summary,
                }
            )
            continue

        if not (existing_request_ids and client["id"] in existing_request_ids):
            db.create_request(
                {
                    "id": req_id,
                    "timestamp": utc_now_iso(),
                    "admin": admin_user,
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "client_ip": client["ip"],
                    "request_text": request_text,
                    "action": action,
                    "generated_command": command,
                    "risk_level": risk_level,
                    "status": "running",
                    "approved_by": approved_by,
                    "result_summary": "Executing...",
                }
            )

        exec_res = await hub.dispatch_to_agent(client["id"], req_id, command)
        exit_code = exec_res.get("exit_code")
        duration_ms = exec_res.get("duration_ms", 0)
        stdout = exec_res.get("stdout", "")
        stderr = exec_res.get("stderr", "")
        status = exec_res.get("status") or ("success" if exit_code == 0 else "failed")
        first_line = (stdout.strip().splitlines()[0] if stdout.strip() else stderr.strip() or f"Exit {exit_code}")[:140]

        entry = db.update_request_result(
            req_id,
            status=status,
            approved_by=approved_by,
            exit_code=exit_code,
            duration_ms=duration_ms,
            stdout=stdout,
            stderr=stderr,
            result_summary=first_line,
        )
        db.append_audit_event(
            "command_executed",
            approved_by or admin_user,
            client_id=client["id"],
            request_id=req_id,
            details={"command": command, "exit_code": exit_code, "status": status},
        )
        if entry:
            await hub.broadcast_admin({"type": "history_appended", "entry": entry})

        results.append(
            {
                "client_id": client["id"],
                "client_hostname": client["hostname"],
                "status": status,
                "risk_level": risk_level,
                "generated_command": command,
                "exit_code": exit_code,
                "duration_ms": duration_ms,
                "stdout": stdout,
                "stderr": stderr,
                "summary": first_line,
            }
        )

    return {
        "status": results[0]["status"] if len(results) == 1 else "success",
        "risk_level": risk_level,
        "generated_command": command,
        "results": results,
    }


@app.get("/api/health")
async def get_health() -> Dict[str, Any]:
    ollama_ok = await check_ollama_available()
    return {
        "status": "ok",
        "model": OLLAMA_MODEL,
        "ollama_reachable": ollama_ok,
        "connected_agents": len(hub.agent_sockets),
        "timestamp": utc_now_iso(),
    }


@app.get("/api/auth/me")
async def auth_me(admin: Dict[str, Any] = Depends(require_admin)) -> Dict[str, Any]:
    return {"username": admin["username"], "role": admin["role"]}


@app.post("/api/auth/login")
async def auth_login(body: LoginBody, response: Response) -> Dict[str, Any]:
    user = db.get_user(body.username.strip())
    if not user or not verify_password(body.password, user["password_hash"]):
        db.append_audit_event("login_failed", body.username.strip())
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    token = create_session_token(user["username"], user["role"])
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        max_age=SESSION_TTL_SECONDS,
        path="/",
    )
    db.append_audit_event("login_success", user["username"])
    return {"username": user["username"], "role": user["role"]}


@app.post("/api/auth/logout")
async def auth_logout(request: Request, response: Response) -> Dict[str, Any]:
    session = verify_session_token(request.cookies.get(SESSION_COOKIE_NAME))
    if session:
        db.append_audit_event("logout", session["username"])
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
    return {"status": "logged_out"}


@app.get("/api/clients")
async def list_clients(_: Dict[str, Any] = Depends(require_admin)) -> List[Dict[str, Any]]:
    return db.get_clients()


@app.get("/api/history")
async def list_history(
    status: Optional[str] = Query(default=None),
    risk_level: Optional[str] = Query(default=None),
    q: Optional[str] = Query(default=None),
    _: Dict[str, Any] = Depends(require_admin),
) -> List[Dict[str, Any]]:
    return db.get_history(status=status, risk_level=risk_level, q=q)


@app.post("/api/requests")
async def submit_request(
    body: SubmitRequestBody,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    actor = admin["username"]
    raw_ids = body.client_ids or ([body.client_id] if body.client_id else [])
    if not raw_ids:
        raise HTTPException(status_code=400, detail="At least one client_id is required.")

    targets: List[Dict[str, Any]] = []
    for cid in raw_ids:
        client = db.get_client(cid)
        if not client:
            raise HTTPException(status_code=404, detail=f"Client '{cid}' not found.")
        targets.append(client)

    os_hint = targets[0].get("os_version", "RHEL 7.9")
    recent_entries = db.get_history(limit=1)
    recent_ctx = ""
    if recent_entries:
        last = recent_entries[0]
        recent_ctx = (
            f"Last command: {last.get('generated_command')}\n"
            f"Status: {last.get('status')} (exit_code={last.get('exit_code')})\n"
            f"Stdout: {(last.get('stdout') or '')[:300]}\n"
            f"Stderr: {(last.get('stderr') or '')[:300]}"
        )

    translation = await translate_request(body.request_text, os_hint=os_hint, recent_context=recent_ctx)

    if translation.action == "ANSWER":
        return {
            "status": "success",
            "risk_level": "read_only",
            "results": [
                {
                    "client_id": c["id"],
                    "client_hostname": c["hostname"],
                    "status": "success",
                    "risk_level": "read_only",
                    "generated_command": "",
                    "summary": translation.explanation,
                    "stdout": "",
                    "stderr": "",
                }
                for c in targets
            ],
        }

    if translation.action == "UNKNOWN" or not translation.command:
        results = []
        for client in targets:
            req_id = f"req-{uuid.uuid4().hex[:8]}"
            summary = translation.explanation or "Unsupported request — could not map to a valid command."
            entry = db.create_request(
                {
                    "id": req_id,
                    "timestamp": utc_now_iso(),
                    "admin": actor,
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "client_ip": client["ip"],
                    "request_text": body.request_text,
                    "action": "UNKNOWN",
                    "generated_command": "",
                    "risk_level": "read_only",
                    "status": "unsupported",
                    "result_summary": summary,
                }
            )
            db.append_audit_event("request_unsupported", actor, client_id=client["id"], request_id=req_id)
            await hub.broadcast_admin({"type": "history_appended", "entry": entry})
            results.append(
                {
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "status": "unsupported",
                    "risk_level": "read_only",
                    "generated_command": "",
                    "summary": summary,
                    "stdout": "",
                    "stderr": "",
                }
            )
        return {"status": "unsupported", "results": results}

    assessment = assess_command(translation.command)

    if not assessment.allowed:
        results = []
        for client in targets:
            req_id = f"req-{uuid.uuid4().hex[:8]}"
            entry = db.create_request(
                {
                    "id": req_id,
                    "timestamp": utc_now_iso(),
                    "admin": actor,
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "client_ip": client["ip"],
                    "request_text": body.request_text,
                    "action": translation.action,
                    "generated_command": translation.command,
                    "risk_level": assessment.risk_level,
                    "status": "blocked",
                    "result_summary": assessment.reason,
                }
            )
            db.append_audit_event(
                "command_blocked",
                actor,
                client_id=client["id"],
                request_id=req_id,
                details={"command": translation.command, "reason": assessment.reason},
            )
            await hub.broadcast_admin({"type": "history_appended", "entry": entry})
            results.append(
                {
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "status": "blocked",
                    "risk_level": assessment.risk_level,
                    "generated_command": translation.command,
                    "summary": assessment.reason,
                    "stdout": "",
                    "stderr": assessment.reason,
                }
            )
        return {"status": "blocked", "risk_level": assessment.risk_level, "results": results}

    # Require explicit administrator approval before executing any command on targets
    require_approval = os.getenv("RAS_REQUIRE_APPROVAL_ALL", "1") == "1"
    if require_approval or assessment.requires_confirmation:
        batch_id = f"batch-{uuid.uuid4().hex[:8]}"
        req_map: Dict[str, str] = {}
        for client in targets:
            req_id = f"req-{uuid.uuid4().hex[:8]}"
            req_map[client["id"]] = req_id
            db.create_request(
                {
                    "id": req_id,
                    "timestamp": utc_now_iso(),
                    "admin": actor,
                    "client_id": client["id"],
                    "client_hostname": client["hostname"],
                    "client_ip": client["ip"],
                    "request_text": body.request_text,
                    "action": translation.action,
                    "generated_command": translation.command,
                    "risk_level": assessment.risk_level,
                    "status": "pending_confirmation",
                    "result_summary": "Awaiting administrator approval.",
                }
            )
        hub.pending_batches[batch_id] = {
            "client_ids": [c["id"] for c in targets],
            "request_text": body.request_text,
            "action": translation.action,
            "command": translation.command,
            "risk_level": assessment.risk_level,
            "request_ids": req_map,
        }
        return {
            "requires_confirmation": True,
            "status": "pending_confirmation",
            "request_id": batch_id,
            "generated_command": translation.command,
            "risk_level": assessment.risk_level,
            "explanation": translation.explanation,
        }

    return await _execute_for_targets(
        targets=targets,
        request_text=body.request_text,
        action=translation.action,
        command=translation.command,
        risk_level=assessment.risk_level,
        admin_user=actor,
    )


@app.post("/api/requests/{batch_id}/approve")
async def approve_request(
    batch_id: str,
    body: Optional[ApproveRequestBody] = None,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    batch = hub.pending_batches.pop(batch_id, None)
    if not batch:
        raise HTTPException(status_code=404, detail="Pending approval not found or already resolved.")

    command_to_run = batch["command"]
    risk_level = batch.get("risk_level", "read_only")

    if body and body.command is not None and body.command.strip():
        edited = body.command.strip()
        if edited != command_to_run:
            recheck = assess_command(edited)
            if not recheck.allowed:
                for cid, req_id in batch["request_ids"].items():
                    db.update_request_command(req_id, edited, recheck.risk_level)
                    entry = db.update_request_result(
                        req_id,
                        status="blocked",
                        approved_by=admin["username"],
                        result_summary=recheck.reason,
                    )
                    db.append_audit_event(
                        "edited_command_blocked",
                        admin["username"],
                        client_id=cid,
                        request_id=req_id,
                        details={"original": command_to_run, "edited": edited, "reason": recheck.reason},
                    )
                    if entry:
                        await hub.broadcast_admin({"type": "history_appended", "entry": entry})
                return {
                    "status": "blocked",
                    "risk_level": recheck.risk_level,
                    "generated_command": edited,
                    "results": [
                        {
                            "client_id": cid,
                            "status": "blocked",
                            "risk_level": recheck.risk_level,
                            "generated_command": edited,
                            "summary": recheck.reason,
                            "stdout": "",
                            "stderr": recheck.reason,
                        }
                        for cid in batch["client_ids"]
                    ],
                }
            command_to_run = edited
            risk_level = recheck.risk_level
            for cid, req_id in batch["request_ids"].items():
                db.update_request_command(req_id, command_to_run, risk_level)
                db.append_audit_event(
                    "command_edited",
                    admin["username"],
                    client_id=cid,
                    request_id=req_id,
                    details={"original": batch["command"], "edited": command_to_run},
                )

    targets = [c for cid in batch["client_ids"] if (c := db.get_client(cid))]
    return await _execute_for_targets(
        targets=targets,
        request_text=batch["request_text"],
        action=batch["action"],
        command=command_to_run,
        risk_level=risk_level,
        admin_user=admin["username"],
        approved_by=admin["username"],
        existing_request_ids=batch["request_ids"],
    )


@app.post("/api/requests/{batch_id}/cancel")
async def cancel_request(
    batch_id: str,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    batch = hub.pending_batches.pop(batch_id, None)
    if not batch:
        raise HTTPException(status_code=404, detail="Pending approval not found or already resolved.")

    results = []
    for cid, req_id in batch["request_ids"].items():
        entry = db.update_request_result(
            req_id,
            status="cancelled",
            result_summary="Cancelled by administrator before execution.",
        )
        db.append_audit_event("command_cancelled", admin["username"], client_id=cid, request_id=req_id)
        if entry:
            await hub.broadcast_admin({"type": "history_appended", "entry": entry})
            results.append(
                {
                    "client_id": cid,
                    "client_hostname": entry["client_hostname"],
                    "status": "cancelled",
                    "risk_level": "modifying",
                    "generated_command": batch["command"],
                    "summary": "Cancelled by administrator.",
                    "stdout": "",
                    "stderr": "",
                }
            )
    return {"status": "cancelled", "results": results}


class ClientMetadataBody(BaseModel):
    display_name: Optional[str] = Field(default=None, max_length=80)
    hidden_from_topology: Optional[bool] = None
    department: Optional[str] = None
    location: Optional[str] = None
    group_id: Optional[str] = None
    tags: Optional[List[str]] = None


class GroupCreateBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    category: str = Field(default="department", max_length=40)
    description: str = Field(default="", max_length=240)


class GroupRenameBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)


class UserCreateBody(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    password: str = Field(..., min_length=6, max_length=128)
    role: str = Field(default="operator", pattern="^(admin|operator)$")


@app.get("/api/clients/{client_id}/metrics")
async def get_client_metrics(
    client_id: str,
    window: int = Query(default=3600, ge=60, le=604800),
    _: Dict[str, Any] = Depends(require_admin),
) -> List[Dict[str, Any]]:
    return db.get_metric_samples(client_id, window_seconds=window)


@app.patch("/api/clients/{client_id}")
async def update_client_meta(
    client_id: str,
    body: ClientMetadataBody,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    updated = db.update_client_metadata(
        client_id,
        department=body.department,
        location=body.location,
        group_id=body.group_id,
        tags=body.tags,
        display_name=body.display_name.strip() if body.display_name is not None else None,
        hidden_from_topology=body.hidden_from_topology,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Client not found.")
    db.append_audit_event("client_metadata_updated", admin["username"], client_id=client_id)
    await hub.broadcast_admin({"type": "client_status", "client": updated})
    return updated


@app.get("/api/groups")
async def get_groups(_: Dict[str, Any] = Depends(require_admin)) -> List[Dict[str, Any]]:
    return db.list_groups()


@app.post("/api/groups")
async def create_group(
    body: GroupCreateBody,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    gid = f"grp-{uuid.uuid4().hex[:8]}"
    try:
        grp = db.create_group(gid, body.name.strip(), body.category, body.description)
    except Exception:
        raise HTTPException(status_code=400, detail="Group name already exists.")
    db.append_audit_event("group_created", admin["username"], details={"name": body.name})
    return grp


@app.patch("/api/groups/{group_id}")
async def rename_group(
    group_id: str,
    body: GroupRenameBody,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    grp = db.rename_group(group_id, body.name.strip())
    if not grp:
        raise HTTPException(status_code=404, detail="Group not found.")
    db.append_audit_event("group_renamed", admin["username"], details={"id": group_id, "name": body.name})
    return grp


@app.delete("/api/groups/{group_id}")
async def remove_group(
    group_id: str,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    if not db.delete_group(group_id):
        raise HTTPException(status_code=404, detail="Group not found.")
    db.append_audit_event("group_deleted", admin["username"], details={"id": group_id})
    return {"status": "deleted"}


@app.get("/api/alerts")
async def get_alerts(
    status: Optional[str] = Query(default=None),
    severity: Optional[str] = Query(default=None),
    _: Dict[str, Any] = Depends(require_admin),
) -> List[Dict[str, Any]]:
    return db.list_alerts(status=status, severity=severity)


@app.post("/api/alerts/{alert_id}/acknowledge")
async def ack_alert(
    alert_id: str,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    alert = db.acknowledge_alert(alert_id, admin["username"])
    if not alert:
        raise HTTPException(status_code=404, detail="Alert not found.")
    db.append_audit_event("alert_acknowledged", admin["username"], details={"alert_id": alert_id})
    await hub.broadcast_admin({"type": "alert_updated", "alert": alert})
    return alert


@app.get("/api/settings")
async def get_settings(_: Dict[str, Any] = Depends(require_admin)) -> Dict[str, Any]:
    return {"thresholds": db.get_thresholds()}


@app.put("/api/settings")
async def update_settings(
    payload: Dict[str, Any],
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    saved = db.save_thresholds(payload.get("thresholds", payload))
    db.append_audit_event("settings_updated", admin["username"], details=saved)
    return {"thresholds": saved}


@app.get("/api/users")
async def get_users(_: Dict[str, Any] = Depends(require_admin)) -> List[Dict[str, Any]]:
    return db.list_users()


@app.post("/api/users")
async def add_user(
    body: UserCreateBody,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    if admin.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Only admins can create users.")
    if db.get_user(body.username.strip()):
        raise HTTPException(status_code=400, detail="Username already exists.")
    user = db.create_user(body.username.strip(), hash_password(body.password), role=body.role)
    db.append_audit_event("user_created", admin["username"], details={"created_user": user["username"], "role": user["role"]})
    return user


@app.delete("/api/users/{username}")
async def remove_user(
    username: str,
    admin: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    if admin.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Only admins can delete users.")
    if username == admin["username"]:
        raise HTTPException(status_code=400, detail="Cannot delete your own active account.")
    if not db.delete_user(username):
        raise HTTPException(status_code=404, detail="User not found.")
    db.append_audit_event("user_deleted", admin["username"], details={"deleted_user": username})
    return {"status": "deleted"}


@app.websocket("/ws/admin")
async def admin_websocket(websocket: WebSocket) -> None:
    session = verify_session_token(websocket.cookies.get(SESSION_COOKIE_NAME))
    if not session:
        await websocket.close(code=4401)
        return
    await websocket.accept()
    hub.admin_sockets.add(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        hub.admin_sockets.discard(websocket)
    except Exception:
        hub.admin_sockets.discard(websocket)


@app.websocket("/ws/agent")
async def agent_websocket(websocket: WebSocket) -> None:
    if AGENT_TOKEN:
        token = websocket.headers.get("authorization", "").removeprefix("Bearer ").strip()
        if token != AGENT_TOKEN:
            await websocket.close(code=4401)
            return

    await websocket.accept()
    client_id: Optional[str] = None

    try:
        while True:
            raw = await websocket.receive_text()
            msg = json.loads(raw)
            msg_type = msg.get("type")

            if msg_type == "register":
                client_id = str(msg.get("client_id") or msg.get("hostname") or uuid.uuid4().hex[:8])
                hub.agent_sockets[client_id] = websocket
                hub.agent_last_seen_mono[client_id] = time.monotonic()

                client_record = db.upsert_client(
                    {
                        "id": client_id,
                        "hostname": msg.get("hostname", client_id),
                        "ip": msg.get("ip") or (websocket.client.host if websocket.client else "127.0.0.1"),
                        "os_version": msg.get("os_version", "RHEL 7.9"),
                        "kernel": msg.get("kernel", ""),
                        "agent_version": msg.get("agent_version", "ras-agent"),
                        "status": "online",
                        "last_seen": utc_now_iso(),
                        "uptime": msg.get("uptime", ""),
                        "cpu_percent": msg.get("cpu_percent"),
                        "memory_percent": msg.get("memory_percent"),
                        "disk_percent": msg.get("disk_percent"),
                    }
                )
                db.insert_metric_sample(
                    client_id,
                    msg.get("cpu_percent"),
                    msg.get("memory_percent"),
                    msg.get("disk_percent"),
                )
                db.append_audit_event("client_registered", client_id, client_id=client_id)
                await _evaluate_client_alerts(client_record)
                await hub.broadcast_admin({"type": "client_status", "client": client_record})

            elif msg_type == "heartbeat" and client_id:
                hub.agent_last_seen_mono[client_id] = time.monotonic()
                updated = db.update_client_heartbeat(
                    client_id,
                    uptime=str(msg.get("uptime", "")),
                    cpu_percent=msg.get("cpu_percent"),
                    memory_percent=msg.get("memory_percent"),
                    disk_percent=msg.get("disk_percent"),
                )
                if updated:
                    db.insert_metric_sample(
                        client_id,
                        msg.get("cpu_percent"),
                        msg.get("memory_percent"),
                        msg.get("disk_percent"),
                    )
                    await _evaluate_client_alerts(updated)
                    await hub.broadcast_admin({"type": "client_heartbeat", "client": updated})

            elif msg_type == "exec_result":
                req_id = msg.get("request_id")
                fut = hub.pending_exec_futures.get(req_id) if req_id else None
                if fut and not fut.done():
                    # The Go agent omits zero-valued exit_code fields from its JSON.
                    exit_code = msg.get("exit_code", 0)
                    fut.set_result(
                        {
                            "status": "success" if exit_code == 0 else "failed",
                            "exit_code": exit_code,
                            "duration_ms": msg.get("duration_ms", 0),
                            "stdout": msg.get("stdout", ""),
                            "stderr": msg.get("stderr", ""),
                        }
                    )
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        if client_id:
            hub.agent_sockets.pop(client_id, None)
            hub.agent_last_seen_mono.pop(client_id, None)
            updated = db.mark_client_offline(client_id)
            if updated:
                db.append_audit_event("client_disconnected", client_id, client_id=client_id)
                await _evaluate_client_alerts(updated)
                await hub.broadcast_admin({"type": "client_status", "client": updated})


# Serve the Netdata-style frontend directly from FastAPI
app.mount("/src", StaticFiles(directory=PROJECT_ROOT / "src"), name="src")
app.mount("/assets", StaticFiles(directory=PROJECT_ROOT / "assets"), name="assets")


@app.get("/styles.css")
async def serve_styles() -> FileResponse:
    return FileResponse(PROJECT_ROOT / "styles.css", media_type="text/css")


@app.get("/")
async def serve_index() -> FileResponse:
    return FileResponse(PROJECT_ROOT / "index.html", media_type="text/html")
