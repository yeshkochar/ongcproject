"""
Local AI translation module using Ollama (qwen3:4b by default).

Converts any administrator prompt into either:
  - A shell command to execute on the target machine
  - A direct plain-English answer (for follow-up questions like "why did it fail?")
  - UNKNOWN if the request is nonsensical or impossible
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from typing import Optional

import httpx

# Use 127.0.0.1 instead of localhost to avoid macOS IPv6 (::1) connection refused
OLLAMA_URL = os.getenv("RAS_OLLAMA_URL", "http://127.0.0.1:11434")
OLLAMA_MODEL = os.getenv("RAS_OLLAMA_MODEL", "qwen3:4b")
ALLOW_RULE_FALLBACK = os.getenv("RAS_ALLOW_RULE_FALLBACK", "1") == "1"

# Exact Command Centre prompts that already have OS-specific rules.
QUICK_CHECK_PROMPTS = frozenset({
    "check disk utilisation",
    "show top 5 cpu processes",
    "check memory usage",
    "which os is installed?",
    "show network interfaces and ip",
    "show system uptime and load",
    "list listening network ports",
})

PACKAGE_CHECK_PROMPT = re.compile(r"is\s+([a-z0-9][a-z0-9_.-]*)\s+installed\s*\??")

SYSTEM_PROMPT = """You are a senior systems administration assistant for RHEL 7.9, macOS, and Windows machines inside a remote terminal console.
Convert the administrator's prompt into ONE accurate shell command for the Target OS, OR answer a follow-up question using the recent execution context.

Return ONLY valid JSON with these exact keys:
{
  "action": "CHECK_DISK | CHECK_OS | CHECK_MEMORY | CUSTOM | ANSWER | UNKNOWN",
  "command": "single shell command to run, or empty string for ANSWER / UNKNOWN",
  "explanation": "concise plain-English explanation or answer"
}

Rules:
- Adapt commands to the Target OS:
  - RHEL 7.9 / Linux: df -h, cat /etc/redhat-release && uname -r, free -h, systemctl, yum, ss, ip
  - macOS / Darwin: df -h, sw_vers && uname -a, vm_stat, python3, ifconfig, lsof
  - Windows: wmic logicaldisk get size,freespace,caption, systeminfo | findstr /B /C:"OS Name" /C:"OS Version", tasklist, ipconfig, netstat -ano
- For "is <tool> installed?" on macOS/Linux, check both `<tool>` and `<tool>3` if relevant (e.g. `which python3 || which python`). On Windows use `where <tool>`.
- If the user types a direct shell command (e.g. "ls -la /var/log", "dir", "uname -a", "python3 --version"), set action to "CUSTOM" and command to that command.
- If the user asks a follow-up question about the previous output (e.g. "why did it fail?"), set action to "ANSWER", command to "", and explain clearly in "explanation".
- Never wrap JSON in markdown code fences.
"""


@dataclass
class LlmTranslation:
    action: str
    command: str
    explanation: str
    source: str  # "ollama" | "rule_fallback"
    error: Optional[str] = None


def _extract_json_object(raw_text: str) -> dict:
    cleaned = raw_text.strip()
    cleaned = re.sub(r"<think>.*?</think>", "", cleaned, flags=re.DOTALL).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.DOTALL).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end != -1 and end > start:
        cleaned = cleaned[start : end + 1]
    return json.loads(cleaned)


def _rule_fallback(request_text: str, os_hint: str, last_error: Optional[str] = None) -> LlmTranslation:
    lower = request_text.strip().lower()
    is_macos = "darwin" in os_hint.lower() or "macos" in os_hint.lower()
    is_windows = "windows" in os_hint.lower() or "microsoft" in os_hint.lower()

    pkg_match = PACKAGE_CHECK_PROMPT.fullmatch(lower)
    if pkg_match:
        pkg = pkg_match.group(1)
        if is_windows:
            cmd = "where python3 || where python" if pkg == "python" else f"where {pkg}"
        else:
            cmd = "command -v python3 || command -v python" if pkg == "python" else f"command -v {pkg}"
        return LlmTranslation("CUSTOM", cmd, f"Check whether {pkg} is available on PATH.", "rule_fallback")
    if re.search(r"\b(disk|storage|space|utilisation|utilization|df|filesystem)\b", lower):
        if is_windows:
            cmd = "wmic logicaldisk get caption,size,freespace"
        elif is_macos:
            cmd = "df -h"
        else:
            return LlmTranslation("CHECK_DISK", "df -h -l", "Check local filesystem disk usage.", "rule_fallback")
        return LlmTranslation("CHECK_DISK", cmd, "Check filesystem disk space usage.", "rule_fallback")
    ver_match = re.search(r"\b([a-z0-9_.-]+)\s+version\b", lower)
    if ver_match and ver_match.group(1) not in {"os", "system", "operating", "linux", "rhel", "kernel", "mac", "macos", "windows"}:
        tool = ver_match.group(1)
        cmd = "python3 --version || python --version" if tool == "python" else f"{tool} --version"
        return LlmTranslation("CUSTOM", cmd, f"Check {tool} version.", "rule_fallback")
    if re.search(r"\b(os|operating system|redhat|rhel|os version|release|kernel|uname)\b", lower):
        if is_windows:
            cmd = "ver"
        elif is_macos:
            cmd = "sw_vers && uname -a"
        else:
            cmd = "cat /etc/redhat-release && uname -r"
        return LlmTranslation("CHECK_OS", cmd, "Check operating system release and kernel.", "rule_fallback")
    if re.search(r"\b(memory|ram|mem|swap|free)\b", lower):
        if is_windows:
            cmd = "wmic OS get FreePhysicalMemory,TotalVisibleMemorySize /Value"
        elif is_macos:
            cmd = "vm_stat"
        else:
            cmd = "free -h"
        return LlmTranslation("CHECK_MEMORY", cmd, "Check memory and swap utilisation.", "rule_fallback")
    if re.search(r"\b(process|processes|cpu|top)\b", lower):
        if is_windows:
            cmd = "tasklist"
        elif is_macos:
            cmd = "ps aux | head -n 10"
        else:
            cmd = "ps -eo pid,ppid,cmd,%mem,%cpu --sort=-%cpu | head -n 6"
        return LlmTranslation("CUSTOM", cmd, "List top processes.", "rule_fallback")
    if re.search(r"\b(uptime|load)\b", lower):
        cmd = "net statistics workstation" if is_windows else "uptime"
        return LlmTranslation("CUSTOM", cmd, "Check system uptime.", "rule_fallback")
    if re.search(r"\b(ip|network|interfaces|ifconfig|ipconfig)\b", lower):
        cmd = "ipconfig" if is_windows else ("ifconfig" if is_macos else "ip addr show")
        return LlmTranslation("CUSTOM", cmd, "Inspect network interfaces and IP addresses.", "rule_fallback")
    if re.search(r"\b(ports|listening|sockets)\b", lower):
        cmd = "netstat -ano" if is_windows else ("lsof -i -P -n | head -n 15" if is_macos else "ss -tulnp")
        return LlmTranslation("CUSTOM", cmd, "List listening network ports.", "rule_fallback")

    detail = f" ({last_error})" if last_error else ""
    return LlmTranslation(
        "UNKNOWN",
        "",
        f"Could not map request to a command{detail}.",
        "rule_fallback",
        error=last_error,
    )


async def check_ollama_available() -> bool:
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            resp = await client.get(f"{OLLAMA_URL}/api/tags")
            return resp.status_code == 200
    except Exception:
        return False


async def translate_request(
    request_text: str,
    os_hint: str = "RHEL 7.9",
    recent_context: str = "",
) -> LlmTranslation:
    normalized_request = request_text.strip().casefold()
    if normalized_request in QUICK_CHECK_PROMPTS or PACKAGE_CHECK_PROMPT.fullmatch(normalized_request):
        return _rule_fallback(request_text, os_hint)

    context_block = f"\nRecent execution context:\n{recent_context}" if recent_context else ""
    user_prompt = f"Target OS: {os_hint}{context_block}\nAdministrator prompt: {request_text}"

    last_error: Optional[str] = None
    async with httpx.AsyncClient(timeout=60.0) as client:
        for attempt in range(2):
            try:
                resp = await client.post(
                    f"{OLLAMA_URL}/api/chat",
                    json={
                        "model": OLLAMA_MODEL,
                        "stream": False,
                        "format": "json",
                        "options": {"temperature": 0.1},
                        "messages": [
                            {"role": "system", "content": SYSTEM_PROMPT},
                            {
                                "role": "user",
                                "content": user_prompt
                                if attempt == 0
                                else f"{user_prompt}\nReminder: Reply with raw JSON only.",
                            },
                        ],
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                content = (data.get("message") or {}).get("content", "")
                parsed = _extract_json_object(content)
                action = str(parsed.get("action") or "UNKNOWN").upper()
                command = str(parsed.get("command") or "").strip()
                explanation = str(parsed.get("explanation") or "").strip()
                return LlmTranslation(
                    action=action,
                    command=command,
                    explanation=explanation,
                    source="ollama",
                )
            except (httpx.RequestError, httpx.HTTPStatusError) as exc:
                last_error = f"Ollama {type(exc).__name__}: {exc}" if str(exc) else f"Ollama {type(exc).__name__}"
                print(f"[llm] {last_error}")
                break
            except (ValueError, KeyError, TypeError) as exc:
                last_error = f"Malformed LLM JSON (attempt {attempt + 1}): {exc}"
                print(f"[llm] {last_error}")
                continue

    if ALLOW_RULE_FALLBACK:
        fallback = _rule_fallback(request_text, os_hint, last_error=last_error)
        return fallback

    return LlmTranslation(
        action="UNKNOWN",
        command="",
        explanation=last_error or "Local LLM unavailable.",
        source="ollama",
        error=last_error,
    )
