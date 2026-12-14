"""
Authentication & session utilities for Remote Administration System.
Uses Python standard-library PBKDF2-HMAC-SHA256 password hashing and
HMAC-SHA256 signed session cookies (zero external dependencies).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path
from typing import Any, Dict, Optional

SESSION_COOKIE_NAME = "ras_session"
SESSION_TTL_SECONDS = int(os.getenv("RAS_SESSION_TTL_SECONDS", "43200"))  # 12 hours
_SECRET_FILE = Path(__file__).resolve().parent / ".session_secret"


def _load_or_create_secret() -> str:
    env_secret = os.getenv("RAS_SESSION_SECRET")
    if env_secret:
        return env_secret
    try:
        if _SECRET_FILE.exists():
            val = _SECRET_FILE.read_text(encoding="utf-8").strip()
            if val:
                return val
        val = secrets.token_hex(32)
        _SECRET_FILE.write_text(val, encoding="utf-8")
        return val
    except Exception:
        return secrets.token_hex(32)


SESSION_SECRET = _load_or_create_secret()


def hash_password(password: str, salt: Optional[str] = None) -> str:
    salt_val = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt_val.encode("utf-8"),
        200_000,
    ).hex()
    return f"pbkdf2_sha256${salt_val}${digest}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, salt_val, expected_hex = stored_hash.split("$", 2)
        if algo != "pbkdf2_sha256":
            return False
        candidate = hash_password(password, salt=salt_val)
        return hmac.compare_digest(candidate, stored_hash)
    except Exception:
        return False


def create_session_token(username: str, role: str) -> str:
    payload = {
        "u": username,
        "r": role,
        "exp": int(time.time()) + SESSION_TTL_SECONDS,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(SESSION_SECRET.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{b64}.{sig}"


def verify_session_token(token: Optional[str]) -> Optional[Dict[str, Any]]:
    if not token or "." not in token:
        return None
    try:
        b64, sig = token.split(".", 1)
        expected_sig = hmac.new(
            SESSION_SECRET.encode("utf-8"), b64.encode("ascii"), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        padded = b64 + "=" * (-len(b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return {"username": payload["u"], "role": payload.get("r", "admin")}
    except Exception:
        return None
