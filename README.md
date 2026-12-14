# Remote Administration System — Netdata-Style Fleet Console

Real-time observability and natural-language remote administration console for RHEL 7.9 machines, styled after the **Netdata Cloud / Agent** cockpit (with a Dark Telemetry default theme and an ONGC Maroon Light theme toggle).

**Zero mock data:** All nodes, telemetry sparklines, command executions, and audit records come directly from your FastAPI REST + WebSocket backend.

## Opening on Your Mac

```bash
cd /Users/yeshkochar/Desktop/remote-administration-system
python3 -m http.server 8080
```
Open `http://localhost:8080` in your browser.

## Interface Structure

- **Far-Left Icon Rail & Collapsible Fleet Sidebar**: Switch views, toggle the live node tree (`RHEL 7.9 LAN`), filter by Live/Offline, search (`⌘K`), or enable **Batch** multi-node selection.
- **Home Tab**:
  - **Nodes Donut Ring** (Live vs Offline count)
  - **Interactive Hexagonal Nodes Map** (click any node hex tile to jump straight to its command console)
  - **Policy & Risk Breakdown Donut** (`Read-only`, `Modifying`, `Blocked`)
  - **Live Fleet Sparklines** for CPU, Memory, and Root Disk saturation (populated automatically from Go-agent heartbeat telemetry)
- **Nodes Tab**: Dense tabular fleet view with inline CPU/RAM/Disk mini-bars, OS/kernel, last heartbeat, 1-click **Console**, and **Export Nodes CSV**.
- **Command Console Tab**: Single or multi-node batch execution, natural-language prompt composer (`⌘↵` to run), **Safety Gate Confirmation** (`Approve & Execute` / `Cancel`) for modifying commands, and `stdout`/`stderr` terminal panes with copy buttons.
- **Alerts & Audit Tab**: Filterable audit log by status & risk level, click-to-inspect detail modal, and CSV/JSON export.
- **Backend & API Tab**: Configure REST Base URL and WebSocket URL, run `/health` checks, and inspect live WebSocket connection events.

## Real-Time FastAPI & WebSocket Contract

- `GET /api/health` -> `{"status": "ok", "model": "qwen3:4b"}`
- `GET /api/clients` -> list of `{ id, hostname, ip, os_version, kernel, status, last_seen, uptime, agent_version, cpu_percent?, memory_percent?, disk_percent? }`
- `POST /api/requests` -> `{ client_ids: string[], request_text: string }`
- `POST /api/requests/{id}/approve` & `POST /api/requests/{id}/cancel`
- `GET /api/history` -> list of audit records
- `WS /ws/admin` -> JSON frames with `type: "client_status" | "client_heartbeat" | "exec_result" | "history_appended"`
