"""
Independent server-side command safety classifier & blocklist.

Never trusts the LLM's own risk label alone. Parses chained commands and
enforces three strict policy levels:
  - read_only:   auto-executes
  - modifying:   requires explicit administrator confirmation
  - destructive: blocked by server policy
"""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass
from typing import Tuple

DESTRUCTIVE_PATTERNS = [
    r"\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(/|/\*|/etc|/usr|/var|/boot|/home)\b",
    r"\brm\s+-[a-zA-Z]*r[a-zA-Z]*f",
    r"\bmkfs(\.[a-z0-9]+)?\b",
    r"\bdd\s+.*\bof=/dev/",
    r"\b(shutdown|reboot|poweroff|halt|init\s+[06])\b",
    r":\(\)\s*\{\s*:\|\s*:\s*&\s*\}\s*;:",
    r"\b(curl|wget)\b.*\|\s*(sh|bash|zsh)\b",
    r">\s*/dev/sd[a-z]",
    r"\bwipefs\b",
    r"\bparted\b",
    r"\bfdisk\b",
]

READ_ONLY_COMMANDS = {
    "df",
    "free",
    "uname",
    "uptime",
    "hostname",
    "whoami",
    "id",
    "ps",
    "top",
    "ls",
    "cat",
    "head",
    "tail",
    "grep",
    "egrep",
    "awk",
    "sort",
    "wc",
    "du",
    "lsblk",
    "lscpu",
    "lsmem",
    "ip",
    "ss",
    "netstat",
    "date",
    "timedatectl",
    "who",
    "w",
    "last",
    "journalctl",
    "dmesg",
    "rpm",
    "which",
    "command",
    "echo",
    "sw_vers",
    "vm_stat",
    "lsof",
    "sysctl",
    "pwd",
    "env",
    "printenv",
    "find",
    "stat",
    "file",
    "readlink",
    "dig",
    "nslookup",
    "ping",
    # Windows read-only inspection commands
    "ver",
    "systeminfo",
    "tasklist",
    "ipconfig",
    "where",
    "dir",
    "findstr",
    "wmic",
}

MODIFYING_PREFIXES = {
    "systemctl",
    "service",
    "yum",
    "useradd",
    "usermod",
    "groupadd",
    "chmod",
    "chown",
    "mkdir",
    "touch",
    "cp",
    "mv",
    "firewall-cmd",
    "setenforce",
}


@dataclass
class SafetyAssessment:
    risk_level: str  # read_only | modifying | destructive
    allowed: bool
    requires_confirmation: bool
    reason: str


def _split_chained_segments(command: str) -> list[str]:
    # Split on ;, &&, ||, and | while keeping segments for independent inspection
    return [seg.strip() for seg in re.split(r"\s*(?:&&|\|\||;|\|)\s*", command) if seg.strip()]


def _classify_segment(segment: str) -> Tuple[str, str]:
    lower = segment.lower()

    # Subshell or command substitution is treated as modifying/high-risk
    if "$(" in segment or "`" in segment:
        return "destructive", "Command substitution ($(...) or backticks) is blocked by server policy."

    # Redirects to files
    if re.search(r"(^|[^>])>{1,2}\s*[^&]", segment):
        return "modifying", "Output redirection to files requires administrator confirmation."

    try:
        tokens = shlex.split(segment)
    except ValueError:
        return "destructive", "Malformed shell quoting rejected by safety parser."

    if not tokens:
        return "destructive", "Empty command segment."

    cmd = tokens[0].split("/")[-1].lower()
    if cmd == "sudo" and len(tokens) > 1:
        cmd = tokens[1].split("/")[-1].lower()
        tokens = tokens[1:]

    if cmd == "systemctl":
        sub = tokens[1].lower() if len(tokens) > 1 else ""
        if sub in {"status", "is-active", "is-enabled", "list-units", "list-unit-files"}:
            return "read_only", "Read-only systemd inspection."
        return "modifying", f"systemctl {sub or 'action'} modifies service state."

    if cmd == "yum":
        sub = tokens[1].lower() if len(tokens) > 1 else ""
        if sub in {"list", "info", "check-update", "repolist"}:
            return "read_only", "Read-only yum query."
        return "modifying", f"yum {sub or 'action'} modifies packages."

    if cmd == "cat":
        # Prevent reading sensitive shadow/private key files
        for arg in tokens[1:]:
            if any(secret in arg for secret in ("/etc/shadow", "/etc/gshadow", "id_rsa", ".pem")):
                return "destructive", "Access to sensitive credential files is blocked."
        return "read_only", "Read-only file inspection."

    if cmd in READ_ONLY_COMMANDS:
        return "read_only", f"Approved read-only command ({cmd})."

    if cmd in {"python", "python3", "node", "git", "go", "java", "docker", "ollama"} and any(
        flag in tokens[1:] for flag in ("--version", "-v", "-V", "version")
    ):
        return "read_only", f"Read-only version check ({cmd})."

    if cmd in MODIFYING_PREFIXES:
        return "modifying", f"Command '{cmd}' may modify system state."

    return "modifying", f"Unlisted command '{cmd}' requires explicit administrator confirmation."


def assess_command(command: str) -> SafetyAssessment:
    cmd = (command or "").strip()
    if not cmd:
        return SafetyAssessment(
            risk_level="destructive",
            allowed=False,
            requires_confirmation=False,
            reason="Empty command cannot be executed.",
        )

    for pattern in DESTRUCTIVE_PATTERNS:
        if re.search(pattern, cmd, re.IGNORECASE):
            return SafetyAssessment(
                risk_level="destructive",
                allowed=False,
                requires_confirmation=False,
                reason="Blocked by server destructive-command policy.",
            )

    segments = _split_chained_segments(cmd)
    if not segments:
        return SafetyAssessment(
            risk_level="destructive",
            allowed=False,
            requires_confirmation=False,
            reason="No executable command segments found.",
        )

    highest_risk = "read_only"
    reason = "All command segments are read-only."
    rank = {"read_only": 0, "modifying": 1, "destructive": 2}

    for seg in segments:
        seg_risk, seg_reason = _classify_segment(seg)
        if rank[seg_risk] > rank[highest_risk]:
            highest_risk = seg_risk
            reason = seg_reason
        if highest_risk == "destructive":
            return SafetyAssessment(
                risk_level="destructive",
                allowed=False,
                requires_confirmation=False,
                reason=reason,
            )

    if highest_risk == "modifying":
        return SafetyAssessment(
            risk_level="modifying",
            allowed=True,
            requires_confirmation=True,
            reason=reason,
        )

    return SafetyAssessment(
        risk_level="read_only",
        allowed=True,
        requires_confirmation=False,
        reason=reason,
    )
