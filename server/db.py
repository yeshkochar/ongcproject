"""
SQLite persistence layer for the Remote Administration System.
Stores registered clients, command requests, execution results,
and an append-only audit_events trail.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

DB_PATH = Path(__file__).resolve().parent / "ras.db"

DEFAULT_THRESHOLDS = {
    "cpu_warning": 90,
    "ram_warning": 85,
    "disk_warning": 80,
    "disk_critical": 95,
    "heartbeat_timeout": 60,
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


class Database:
    def __init__(self, db_path: Path = DB_PATH) -> None:
        self.db_path = db_path
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                PRAGMA journal_mode=WAL;

                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE NOT NULL,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'admin',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS clients (
                    id TEXT PRIMARY KEY,
                    hostname TEXT NOT NULL,
                    ip TEXT NOT NULL,
                    os_version TEXT NOT NULL,
                    kernel TEXT NOT NULL DEFAULT '',
                    agent_version TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'offline',
                    last_seen TEXT NOT NULL,
                    uptime TEXT NOT NULL DEFAULT '',
                    cpu_percent REAL,
                    memory_percent REAL,
                    disk_percent REAL
                );

                CREATE TABLE IF NOT EXISTS requests (
                    id TEXT PRIMARY KEY,
                    timestamp TEXT NOT NULL,
                    admin TEXT NOT NULL,
                    client_id TEXT NOT NULL,
                    client_hostname TEXT NOT NULL,
                    client_ip TEXT NOT NULL DEFAULT '',
                    request_text TEXT NOT NULL,
                    action TEXT NOT NULL DEFAULT '',
                    generated_command TEXT NOT NULL DEFAULT '',
                    risk_level TEXT NOT NULL DEFAULT 'read_only',
                    status TEXT NOT NULL,
                    approved_by TEXT,
                    exit_code INTEGER,
                    duration_ms INTEGER,
                    stdout TEXT NOT NULL DEFAULT '',
                    stderr TEXT NOT NULL DEFAULT '',
                    result_summary TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS audit_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    client_id TEXT,
                    request_id TEXT,
                    details_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS machine_groups (
                    id TEXT PRIMARY KEY,
                    name TEXT UNIQUE NOT NULL,
                    category TEXT NOT NULL DEFAULT 'department',
                    description TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS alerts (
                    id TEXT PRIMARY KEY,
                    client_id TEXT NOT NULL,
                    client_hostname TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    metric TEXT NOT NULL,
                    description TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'active',
                    created_at TEXT NOT NULL,
                    acknowledged_by TEXT,
                    acknowledged_at TEXT,
                    resolved_at TEXT
                );

                CREATE TABLE IF NOT EXISTS metric_samples (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    client_id TEXT NOT NULL,
                    ts_epoch INTEGER NOT NULL,
                    timestamp TEXT NOT NULL,
                    cpu_percent REAL,
                    memory_percent REAL,
                    disk_percent REAL
                );

                CREATE INDEX IF NOT EXISTS idx_metric_samples_client_ts
                ON metric_samples (client_id, ts_epoch DESC);

                CREATE TABLE IF NOT EXISTS app_settings (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL
                );
                """
            )

            # Safe migrations for existing clients table
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(clients)").fetchall()}
            for col_name, col_def in [
                ("department", "TEXT NOT NULL DEFAULT ''"),
                ("location", "TEXT NOT NULL DEFAULT ''"),
                ("group_id", "TEXT NOT NULL DEFAULT ''"),
                ("tags_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("architecture", "TEXT NOT NULL DEFAULT ''"),
                ("display_name", "TEXT NOT NULL DEFAULT ''"),
                ("hidden_from_topology", "INTEGER NOT NULL DEFAULT 0"),
            ]:
                if col_name not in cols:
                    conn.execute(f"ALTER TABLE clients ADD COLUMN {col_name} {col_def}")

    def upsert_client(self, client: Dict[str, Any]) -> Dict[str, Any]:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO clients (
                    id, hostname, ip, os_version, kernel, agent_version,
                    status, last_seen, uptime, cpu_percent, memory_percent, disk_percent
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    hostname = excluded.hostname,
                    ip = excluded.ip,
                    os_version = excluded.os_version,
                    kernel = excluded.kernel,
                    agent_version = excluded.agent_version,
                    status = excluded.status,
                    last_seen = excluded.last_seen,
                    uptime = excluded.uptime,
                    cpu_percent = COALESCE(excluded.cpu_percent, clients.cpu_percent),
                    memory_percent = COALESCE(excluded.memory_percent, clients.memory_percent),
                    disk_percent = COALESCE(excluded.disk_percent, clients.disk_percent)
                """,
                (
                    client["id"],
                    client["hostname"],
                    client["ip"],
                    client.get("os_version", "RHEL 7.9"),
                    client.get("kernel", ""),
                    client.get("agent_version", ""),
                    client.get("status", "online"),
                    client.get("last_seen", now),
                    client.get("uptime", ""),
                    client.get("cpu_percent"),
                    client.get("memory_percent"),
                    client.get("disk_percent"),
                ),
            )
            row = conn.execute("SELECT * FROM clients WHERE id = ?", (client["id"],)).fetchone()
            return dict(row) if row else client

    def update_client_heartbeat(
        self,
        client_id: str,
        uptime: str = "",
        cpu_percent: Optional[float] = None,
        memory_percent: Optional[float] = None,
        disk_percent: Optional[float] = None,
    ) -> Optional[Dict[str, Any]]:
        now = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                UPDATE clients
                SET status = 'online',
                    last_seen = ?,
                    uptime = CASE WHEN ? != '' THEN ? ELSE uptime END,
                    cpu_percent = COALESCE(?, cpu_percent),
                    memory_percent = COALESCE(?, memory_percent),
                    disk_percent = COALESCE(?, disk_percent)
                WHERE id = ?
                """,
                (now, uptime, uptime, cpu_percent, memory_percent, disk_percent, client_id),
            )
            row = conn.execute("SELECT * FROM clients WHERE id = ?", (client_id,)).fetchone()
            return dict(row) if row else None

    def mark_client_offline(self, client_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE clients SET status = 'offline' WHERE id = ?", (client_id,))
            row = conn.execute("SELECT * FROM clients WHERE id = ?", (client_id,)).fetchone()
            return dict(row) if row else None

    def mark_all_clients_offline(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE clients SET status = 'offline'")

    def get_clients(self) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM clients ORDER BY status DESC, hostname ASC"
            ).fetchall()
            return [dict(r) for r in rows]

    def get_client(self, client_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM clients WHERE id = ?", (client_id,)).fetchone()
            return dict(row) if row else None

    def create_request(self, record: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO requests (
                    id, timestamp, admin, client_id, client_hostname, client_ip,
                    request_text, action, generated_command, risk_level, status,
                    approved_by, exit_code, duration_ms, stdout, stderr, result_summary
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record["id"],
                    record.get("timestamp", utc_now_iso()),
                    record.get("admin", "admin"),
                    record["client_id"],
                    record["client_hostname"],
                    record.get("client_ip", ""),
                    record["request_text"],
                    record.get("action", ""),
                    record.get("generated_command", ""),
                    record.get("risk_level", "read_only"),
                    record["status"],
                    record.get("approved_by"),
                    record.get("exit_code"),
                    record.get("duration_ms"),
                    record.get("stdout", ""),
                    record.get("stderr", ""),
                    record.get("result_summary", ""),
                ),
            )
            row = conn.execute("SELECT * FROM requests WHERE id = ?", (record["id"],)).fetchone()
            return dict(row)

    def update_request_command(self, request_id: str, command: str, risk_level: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE requests SET generated_command = ?, risk_level = ? WHERE id = ?",
                (command, risk_level, request_id),
            )

    def update_request_result(
        self,
        request_id: str,
        *,
        status: str,
        approved_by: Optional[str] = None,
        exit_code: Optional[int] = None,
        duration_ms: Optional[int] = None,
        stdout: str = "",
        stderr: str = "",
        result_summary: str = "",
    ) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                UPDATE requests
                SET status = ?,
                    approved_by = COALESCE(?, approved_by),
                    exit_code = COALESCE(?, exit_code),
                    duration_ms = COALESCE(?, duration_ms),
                    stdout = ?,
                    stderr = ?,
                    result_summary = ?
                WHERE id = ?
                """,
                (
                    status,
                    approved_by,
                    exit_code,
                    duration_ms,
                    stdout,
                    stderr,
                    result_summary,
                    request_id,
                ),
            )
            row = conn.execute("SELECT * FROM requests WHERE id = ?", (request_id,)).fetchone()
            return dict(row) if row else None

    def get_request(self, request_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM requests WHERE id = ?", (request_id,)).fetchone()
            return dict(row) if row else None

    def get_history(
        self,
        *,
        status: Optional[str] = None,
        risk_level: Optional[str] = None,
        q: Optional[str] = None,
        limit: int = 200,
    ) -> List[Dict[str, Any]]:
        clauses = []
        params: List[Any] = []
        if status and status != "all":
            clauses.append("status = ?")
            params.append(status)
        if risk_level and risk_level != "all":
            clauses.append("risk_level = ?")
            params.append(risk_level)
        if q:
            like = f"%{q.strip()}%"
            clauses.append(
                "(client_hostname LIKE ? OR request_text LIKE ? OR generated_command LIKE ? OR result_summary LIKE ?)"
            )
            params.extend([like, like, like, like])

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT * FROM requests {where_sql} ORDER BY timestamp DESC, rowid DESC LIMIT ?"
        params.append(limit)

        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
            return [dict(r) for r in rows]

    def append_audit_event(
        self,
        event_type: str,
        actor: str,
        *,
        client_id: Optional[str] = None,
        request_id: Optional[str] = None,
        details: Optional[Dict[str, Any]] = None,
    ) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO audit_events (timestamp, event_type, actor, client_id, request_id, details_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    utc_now_iso(),
                    event_type,
                    actor,
                    client_id,
                    request_id,
                    json.dumps(details or {}),
                ),
            )

    def ensure_user(self, username: str, password_hash: str, role: str = "admin") -> None:
        with self._lock, self._connect() as conn:
            existing = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
            if not existing:
                conn.execute(
                    "INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)",
                    (username, password_hash, role, utc_now_iso()),
                )

    def get_user(self, username: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
            return dict(row) if row else None

    def list_users(self) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT id, username, role, created_at FROM users ORDER BY id ASC"
            ).fetchall()
            return [dict(r) for r in rows]

    def create_user(self, username: str, password_hash: str, role: str = "operator") -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)",
                (username, password_hash, role, utc_now_iso()),
            )
            row = conn.execute(
                "SELECT id, username, role, created_at FROM users WHERE username = ?", (username,)
            ).fetchone()
            return dict(row)

    def delete_user(self, username: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM users WHERE username = ?", (username,))
            return cur.rowcount > 0

    def update_client_metadata(
        self,
        client_id: str,
        *,
        department: Optional[str] = None,
        location: Optional[str] = None,
        group_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        display_name: Optional[str] = None,
        hidden_from_topology: Optional[bool] = None,
    ) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            if department is not None:
                conn.execute("UPDATE clients SET department = ? WHERE id = ?", (department, client_id))
            if location is not None:
                conn.execute("UPDATE clients SET location = ? WHERE id = ?", (location, client_id))
            if group_id is not None:
                conn.execute("UPDATE clients SET group_id = ? WHERE id = ?", (group_id, client_id))
            if display_name is not None:
                conn.execute("UPDATE clients SET display_name = ? WHERE id = ?", (display_name, client_id))
            if hidden_from_topology is not None:
                conn.execute(
                    "UPDATE clients SET hidden_from_topology = ? WHERE id = ?",
                    (int(hidden_from_topology), client_id),
                )
            if tags is not None:
                conn.execute("UPDATE clients SET tags_json = ? WHERE id = ?", (json.dumps(tags), client_id))
            row = conn.execute("SELECT * FROM clients WHERE id = ?", (client_id,)).fetchone()
            return dict(row) if row else None

    # --- Metric Samples ---
    def insert_metric_sample(
        self,
        client_id: str,
        cpu_percent: Optional[float],
        memory_percent: Optional[float],
        disk_percent: Optional[float],
    ) -> None:
        now_epoch = int(time.time())
        now_iso = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO metric_samples (client_id, ts_epoch, timestamp, cpu_percent, memory_percent, disk_percent)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (client_id, now_epoch, now_iso, cpu_percent, memory_percent, disk_percent),
            )
            # Keep last 7 days of samples
            cutoff = now_epoch - (7 * 86400)
            conn.execute("DELETE FROM metric_samples WHERE ts_epoch < ?", (cutoff,))

    def get_metric_samples(self, client_id: str, window_seconds: int = 3600, limit: int = 180) -> List[Dict[str, Any]]:
        cutoff = int(time.time()) - max(60, window_seconds)
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT ts_epoch, timestamp, cpu_percent, memory_percent, disk_percent
                FROM metric_samples
                WHERE client_id = ? AND ts_epoch >= ?
                ORDER BY ts_epoch DESC
                LIMIT ?
                """,
                (client_id, cutoff, limit),
            ).fetchall()
            result = [dict(r) for r in rows]
            result.reverse()
            return result

    # --- Machine Groups ---
    def list_groups(self) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM machine_groups ORDER BY name ASC").fetchall()
            return [dict(r) for r in rows]

    def create_group(self, group_id: str, name: str, category: str = "department", description: str = "") -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO machine_groups (id, name, category, description, created_at) VALUES (?, ?, ?, ?, ?)",
                (group_id, name, category, description, utc_now_iso()),
            )
            row = conn.execute("SELECT * FROM machine_groups WHERE id = ?", (group_id,)).fetchone()
            return dict(row)

    def rename_group(self, group_id: str, name: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE machine_groups SET name = ? WHERE id = ?", (name, group_id))
            row = conn.execute("SELECT * FROM machine_groups WHERE id = ?", (group_id,)).fetchone()
            return dict(row) if row else None

    def delete_group(self, group_id: str) -> bool:
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE clients SET group_id = '' WHERE group_id = ?", (group_id,))
            cur = conn.execute("DELETE FROM machine_groups WHERE id = ?", (group_id,))
            return cur.rowcount > 0

    # --- Alerts ---
    def list_alerts(self, status: Optional[str] = None, severity: Optional[str] = None) -> List[Dict[str, Any]]:
        clauses = []
        params: List[Any] = []
        if status and status != "all":
            clauses.append("status = ?")
            params.append(status)
        if severity and severity != "all":
            clauses.append("severity = ?")
            params.append(severity)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                f"SELECT * FROM alerts {where_sql} ORDER BY created_at DESC LIMIT 200",
                params,
            ).fetchall()
            return [dict(r) for r in rows]

    def sync_metric_alert(
        self,
        *,
        client_id: str,
        client_hostname: str,
        metric: str,
        active: bool,
        severity: str,
        description: str,
    ) -> Optional[Dict[str, Any]]:
        """Creates an alert if condition is active and no unresolved duplicate exists; resolves it when cleared."""
        with self._lock, self._connect() as conn:
            existing = conn.execute(
                """
                SELECT * FROM alerts
                WHERE client_id = ? AND metric = ? AND status IN ('active', 'acknowledged')
                ORDER BY created_at DESC LIMIT 1
                """,
                (client_id, metric),
            ).fetchone()

            if active:
                if existing:
                    if existing["severity"] != severity or existing["description"] != description:
                        conn.execute(
                            "UPDATE alerts SET severity = ?, description = ? WHERE id = ?",
                            (severity, description, existing["id"]),
                        )
                        row = conn.execute("SELECT * FROM alerts WHERE id = ?", (existing["id"],)).fetchone()
                        return dict(row) if row else None
                    return None
                alert_id = f"alt-{client_id}-{metric}-{int(time.time())}"
                conn.execute(
                    """
                    INSERT INTO alerts (id, client_id, client_hostname, severity, metric, description, status, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
                    """,
                    (alert_id, client_id, client_hostname, severity, metric, description, utc_now_iso()),
                )
                row = conn.execute("SELECT * FROM alerts WHERE id = ?", (alert_id,)).fetchone()
                return dict(row) if row else None

            if existing:
                conn.execute(
                    "UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ?",
                    (utc_now_iso(), existing["id"]),
                )
                row = conn.execute("SELECT * FROM alerts WHERE id = ?", (existing["id"],)).fetchone()
                return dict(row) if row else None
            return None

    def acknowledge_alert(self, alert_id: str, actor: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE alerts SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = ? WHERE id = ?",
                (actor, utc_now_iso(), alert_id),
            )
            row = conn.execute("SELECT * FROM alerts WHERE id = ?", (alert_id,)).fetchone()
            return dict(row) if row else None

    # --- Settings / Thresholds ---
    def get_thresholds(self) -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value_json FROM app_settings WHERE key = 'thresholds'").fetchone()
            if not row:
                return dict(DEFAULT_THRESHOLDS)
            try:
                saved = json.loads(row["value_json"])
                merged = dict(DEFAULT_THRESHOLDS)
                merged.update(saved)
                return merged
            except Exception:
                return dict(DEFAULT_THRESHOLDS)

    def save_thresholds(self, thresholds: Dict[str, Any]) -> Dict[str, Any]:
        merged = dict(DEFAULT_THRESHOLDS)
        for k in DEFAULT_THRESHOLDS:
            if k in thresholds and isinstance(thresholds[k], (int, float)):
                merged[k] = int(thresholds[k])
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO app_settings (key, value_json) VALUES ('thresholds', ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
                """,
                (json.dumps(merged),),
            )
        return merged
