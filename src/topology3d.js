/**
 * Interactive 3D Isometric Network Topology Engine (100% local, zero external CDN).
 * Renders a central ONGC server rack, 3D client workstations (or group clusters for
 * large fleets up to 500 nodes), animated active data packets, orbit/pan/zoom
 * camera controls, click/double-click/hover interactions, and a 2D SVG fallback.
 */
(function attachTopology3D(global) {
  'use strict';

  const HEALTH_COLORS = {
    healthy: '#16A34A',
    warning: '#F59E0B',
    critical: '#DC2626',
    offline: '#94A3B8'
  };

  class NetworkTopology3D {
    constructor(canvas, tooltipEl, callbacks) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.tooltipEl = tooltipEl;
      this.callbacks = callbacks || {};

      this.clients = [];
      this.groups = [];
      this.thresholds = {};
      this.selectedIds = new Set();
      this.primarySelectedId = null;
      this.highlightedQuery = '';
      this.clusterByGroup = false;
      this.isDark = false;

      // Camera state
      this.yaw = 0.62;
      this.pitch = 0.54;
      this.zoom = 1.0;
      this.panX = 0;
      this.panY = 0;

      // Interaction state
      this.hitNodes = [];
      this.hoveredId = null;
      this.dragMode = null; // 'rotate' | 'pan'
      this.dragMoved = false;
      this.lastX = 0;
      this.lastY = 0;
      this.lastClickTime = 0;
      this.lastClickId = null;

      this.animFrame = null;
      this.tick = 0;
      this.reducedMotion =
        global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;

      this._bindPointerEvents();
      this._startLoop();
    }

    setTheme(isDark) {
      this.isDark = Boolean(isDark);
    }

    setData({ clients, groups, thresholds, selectedIds, primarySelectedId, highlightedQuery, clusterByGroup }) {
      this.clients = clients || [];
      this.groups = groups || [];
      this.thresholds = thresholds || {};
      this.selectedIds = selectedIds || new Set();
      this.primarySelectedId = primarySelectedId || null;
      this.highlightedQuery = (highlightedQuery || '').trim().toLowerCase();
      this.clusterByGroup = Boolean(clusterByGroup) || this.clients.length > 36;
    }

    resetCamera() {
      this.yaw = 0.62;
      this.pitch = 0.54;
      this.zoom = 1.0;
      this.panX = 0;
      this.panY = 0;
    }

    fitToScreen() {
      const count = this.clients.length;
      this.panX = 0;
      this.panY = 0;
      if (count <= 4) this.zoom = 1.1;
      else if (count <= 12) this.zoom = 0.95;
      else if (count <= 30) this.zoom = 0.78;
      else this.zoom = 0.68;
    }

    zoomBy(factor) {
      this.zoom = Math.max(0.4, Math.min(2.4, this.zoom * factor));
    }

    destroy() {
      if (this.animFrame) {
        cancelAnimationFrame(this.animFrame);
        this.animFrame = null;
      }
    }

    _project(x, y, z, cx, cy, scale) {
      const cosY = Math.cos(this.yaw);
      const sinY = Math.sin(this.yaw);
      const cosP = Math.cos(this.pitch);
      const sinP = Math.sin(this.pitch);

      // Rotate around Y
      const rx = x * cosY - z * sinY;
      const rz = x * sinY + z * cosY;

      // Rotate around X (pitch)
      const ry = y * cosP - rz * sinP;
      const depth = y * sinP + rz * cosP;

      const persp = 900 / (900 + depth);
      return {
        x: cx + rx * scale * persp,
        y: cy - ry * scale * persp,
        depth,
        persp
      };
    }

    _drawBox3D(cx, cy, scale, x, y, z, w, h, d, colors) {
      const hw = w / 2;
      const hd = d / 2;
      const pts = [
        this._project(x - hw, y, z - hd, cx, cy, scale),     // 0: bottom back left
        this._project(x + hw, y, z - hd, cx, cy, scale),     // 1: bottom back right
        this._project(x + hw, y, z + hd, cx, cy, scale),     // 2: bottom front right
        this._project(x - hw, y, z + hd, cx, cy, scale),     // 3: bottom front left
        this._project(x - hw, y + h, z - hd, cx, cy, scale), // 4: top back left
        this._project(x + hw, y + h, z - hd, cx, cy, scale), // 5: top back right
        this._project(x + hw, y + h, z + hd, cx, cy, scale), // 6: top front right
        this._project(x - hw, y + h, z + hd, cx, cy, scale)  // 7: top front left
      ];

      const ctx = this.ctx;
      const fillFace = (indices, fill, stroke) => {
        ctx.beginPath();
        ctx.moveTo(pts[indices[0]].x, pts[indices[0]].y);
        for (let i = 1; i < indices.length; i++) {
          ctx.lineTo(pts[indices[i]].x, pts[indices[i]].y);
        }
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
        if (stroke) {
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      };

      // Draw visible faces based on camera yaw
      const sinY = Math.sin(this.yaw);
      const cosY = Math.cos(this.yaw);
      if (cosY >= 0) fillFace([3, 2, 6, 7], colors.front, colors.stroke);
      else fillFace([0, 1, 5, 4], colors.front, colors.stroke);

      if (sinY >= 0) fillFace([0, 3, 7, 4], colors.side, colors.stroke);
      else fillFace([1, 2, 6, 5], colors.side, colors.stroke);

      fillFace([4, 5, 6, 7], colors.top, colors.stroke);

      return pts;
    }

    _computeNodePositions() {
      const nodes = [];
      const clients = this.clients;
      if (clients.length === 0) return nodes;

      if (this.clusterByGroup && clients.length > 24) {
        // Progressive clustering by group_id or OS for large fleets (50-500 machines)
        const buckets = new Map();
        clients.forEach((c) => {
          const key = c.groupId || c.department || c.osVersion.split(' ')[0] || 'General';
          if (!buckets.has(key)) buckets.set(key, []);
          buckets.get(key).push(c);
        });
        const entries = Array.from(buckets.entries());
        const radius = 210;
        entries.forEach(([label, members], i) => {
          const angle = (i / entries.length) * Math.PI * 2;
          nodes.push({
            kind: 'cluster',
            id: `cluster:${label}`,
            label,
            members,
            x: Math.cos(angle) * radius,
            z: Math.sin(angle) * radius
          });
        });
        return nodes;
      }

      // Multi-ring automatic layout for 1..36 machines
      const innerCap = 8;
      clients.forEach((c, idx) => {
        const ring = idx < innerCap ? 0 : 1;
        const ringCount = ring === 0 ? Math.min(clients.length, innerCap) : clients.length - innerCap;
        const ringIdx = ring === 0 ? idx : idx - innerCap;
        const radius = ring === 0 ? (clients.length <= 2 ? 155 : 185) : 300;
        const angleOffset = ring === 0 ? -Math.PI / 2 : -Math.PI / 2 + Math.PI / Math.max(1, ringCount);
        const angle = angleOffset + (ringIdx / Math.max(1, ringCount)) * Math.PI * 2;
        nodes.push({
          kind: 'client',
          client: c,
          x: Math.cos(angle) * radius,
          z: Math.sin(angle) * radius
        });
      });

      return nodes;
    }

    _render() {
      const canvas = this.canvas;
      const dpr = global.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
      }

      const ctx = this.ctx;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, rect.width, rect.height);

      const cx = rect.width / 2 + this.panX;
      const cy = rect.height / 2 + 24 + this.panY;
      const scale = Math.min(rect.width, rect.height) / 520 * this.zoom;

      // 1. Subtle neutral floor grid
      ctx.strokeStyle = this.isDark ? 'rgba(148, 163, 184, 0.10)' : 'rgba(100, 116, 139, 0.14)';
      ctx.lineWidth = 1;
      const gridSpan = 360;
      const step = 60;
      for (let g = -gridSpan; g <= gridSpan; g += step) {
        const p1 = this._project(g, 0, -gridSpan, cx, cy, scale);
        const p2 = this._project(g, 0, gridSpan, cx, cy, scale);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();

        const p3 = this._project(-gridSpan, 0, g, cx, cy, scale);
        const p4 = this._project(gridSpan, 0, g, cx, cy, scale);
        ctx.beginPath();
        ctx.moveTo(p3.x, p3.y);
        ctx.lineTo(p4.x, p4.y);
        ctx.stroke();
      }

      const nodes = this._computeNodePositions();
      const serverCenter = this._project(0, 12, 0, cx, cy, scale);

      // 2. Network connection lines + animated data packets
      nodes.forEach((n, idx) => {
        const nodeCenter = this._project(n.x, 12, n.z, cx, cy, scale);
        let statusKey = 'healthy';
        let isOnline = true;
        if (n.kind === 'client') {
          const evalRes = global.RAS_HEALTH.evaluateClientHealth(n.client, this.thresholds);
          statusKey = evalRes.health;
          isOnline = evalRes.connectivity === 'online';
        } else {
          const anyCrit = n.members.some((m) => global.RAS_HEALTH.evaluateClientHealth(m, this.thresholds).health === 'critical');
          const anyWarn = n.members.some((m) => global.RAS_HEALTH.evaluateClientHealth(m, this.thresholds).health === 'warning');
          const anyOn = n.members.some((m) => m.status === 'online');
          statusKey = !anyOn ? 'offline' : anyCrit ? 'critical' : anyWarn ? 'warning' : 'healthy';
          isOnline = anyOn;
        }

        const lineColor = HEALTH_COLORS[statusKey] || HEALTH_COLORS.offline;
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = isOnline ? 2 : 1.5;
        if (!isOnline) {
          ctx.setLineDash([5, 5]);
        } else {
          ctx.globalAlpha = 0.72;
        }
        ctx.moveTo(serverCenter.x, serverCenter.y);
        ctx.lineTo(nodeCenter.x, nodeCenter.y);
        ctx.stroke();
        ctx.restore();

        // Subtle animated packet along active connections
        if (isOnline && !this.reducedMotion) {
          const t = ((this.tick * 0.012 + idx * 0.19) % 1);
          const px = serverCenter.x + (nodeCenter.x - serverCenter.x) * t;
          const py = serverCenter.y + (nodeCenter.y - serverCenter.y) * t;
          ctx.beginPath();
          ctx.arc(px, py, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = lineColor;
          ctx.fill();
        }
      });

      // 3. Depth-sort 3D objects (server + nodes)
      const drawQueue = [{ kind: 'server', x: 0, z: 0, depth: this._project(0, 0, 0, cx, cy, scale).depth }];
      nodes.forEach((n) => {
        drawQueue.push(Object.assign({}, n, { depth: this._project(n.x, 0, n.z, cx, cy, scale).depth }));
      });
      drawQueue.sort((a, b) => b.depth - a.depth);

      this.hitNodes = [];

      drawQueue.forEach((item) => {
        if (item.kind === 'server') {
          this._drawCentralServer(cx, cy, scale);
        } else if (item.kind === 'client') {
          this._drawClientWorkstation(item.client, item.x, item.z, cx, cy, scale);
        } else if (item.kind === 'cluster') {
          this._drawClusterHub(item, cx, cy, scale);
        }
      });

      ctx.restore();
    }

    _drawCentralServer(cx, cy, scale) {
      const ctx = this.ctx;
      const base = this._project(0, 0, 0, cx, cy, scale);
      // Soft floor shadow
      ctx.beginPath();
      ctx.ellipse(base.x, base.y + 4, 34 * scale, 16 * scale, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.16)';
      ctx.fill();

      // Pedestal + Multi-unit Server Rack
      this._drawBox3D(cx, cy, scale, 0, 0, 0, 44, 6, 44, {
        top: '#E2E8F0',
        front: '#CBD5E1',
        side: '#94A3B8',
        stroke: '#64748B'
      });
      this._drawBox3D(cx, cy, scale, 0, 6, 0, 34, 58, 34, {
        top: '#A62121',
        front: '#8B1919',
        side: '#641010',
        stroke: '#4A0C0C'
      });

      // Rack unit LEDs on front face
      for (let u = 0; u < 4; u++) {
        const led = this._project(-8, 16 + u * 11, 18, cx, cy, scale);
        ctx.beginPath();
        ctx.arc(led.x, led.y, 2.2 * scale, 0, Math.PI * 2);
        ctx.fillStyle = u === 0 ? '#4ADE80' : '#E2E8F0';
        ctx.fill();
      }

      // Floating server label
      const topPt = this._project(0, 74, 0, cx, cy, scale);
      this._drawPillLabel(topPt.x, topPt.y - 8, 'ONGC Central Server', '#8B1919', '#FFFFFF');
    }

    _drawClientWorkstation(client, x, z, cx, cy, scale) {
      const ctx = this.ctx;
      const evalRes = global.RAS_HEALTH.evaluateClientHealth(client, this.thresholds);
      const statusColor = HEALTH_COLORS[evalRes.health] || HEALTH_COLORS.offline;
      const isSelected = this.selectedIds.has(client.id) || this.primarySelectedId === client.id;
      const isHovered = this.hoveredId === client.id;
      const matchesSearch =
        !this.highlightedQuery ||
        `${client.hostname} ${client.ip} ${client.osVersion}`.toLowerCase().includes(this.highlightedQuery);

      ctx.save();
      if (!matchesSearch) {
        ctx.globalAlpha = 0.28;
      }

      const base = this._project(x, 0, z, cx, cy, scale);
      ctx.beginPath();
      ctx.ellipse(base.x, base.y + 3, 28 * scale, 13 * scale, 0, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? 'rgba(139, 25, 25, 0.25)' : 'rgba(15, 23, 42, 0.14)';
      ctx.fill();

      // Base pedestal
      this._drawBox3D(cx, cy, scale, x, 0, z, 42, 4, 34, {
        top: isSelected ? '#FDF2F2' : '#F8FAFC',
        front: isSelected ? '#F5D0D0' : '#E2E8F0',
        side: '#CBD5E1',
        stroke: isSelected ? '#8B1919' : '#94A3B8'
      });

      // Tower geometry
      this._drawBox3D(cx, cy, scale, x - 11, 4, z - 2, 11, 24, 18, {
        top: '#475569',
        front: '#334155',
        side: '#1E293B',
        stroke: '#0F172A'
      });

      // Monitor geometry
      this._drawBox3D(cx, cy, scale, x + 7, 8, z, 22, 18, 5, {
        top: '#334155',
        front: evalRes.connectivity === 'online' ? '#1E293B' : '#475569',
        side: '#0F172A',
        stroke: isSelected ? '#8B1919' : '#0F172A'
      });

      // Status LED dot on tower
      const ledPt = this._project(x - 11, 22, z + 8, cx, cy, scale);
      ctx.beginPath();
      ctx.arc(ledPt.x, ledPt.y, 2.8 * scale, 0, Math.PI * 2);
      ctx.fillStyle = statusColor;
      ctx.fill();

      // Floating hostname + compact metrics label
      const topPt = this._project(x, 34, z, cx, cy, scale);
      const shortHost = client.hostname.length > 18 ? client.hostname.slice(0, 16) + '..' : client.hostname;
      const pillBg = isSelected ? '#8B1919' : this.isDark ? '#1E293B' : '#FFFFFF';
      const pillText = isSelected ? '#FFFFFF' : this.isDark ? '#F1F5F9' : '#172033';
      const pillBorder = isSelected ? '#641010' : isHovered ? '#8B1919' : statusColor;

      this._drawPillLabel(topPt.x, topPt.y - 6, shortHost, pillBg, pillText, pillBorder, statusColor);

      if (evalRes.connectivity === 'online' && typeof client.diskPercent === 'number') {
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.fillStyle = this.isDark ? '#94A3B8' : '#64748B';
        ctx.textAlign = 'center';
        ctx.fillText(
          `CPU ${client.cpuPercent ?? '—'}% · RAM ${client.memPercent ?? '—'}% · Disk ${client.diskPercent}%`,
          topPt.x,
          topPt.y + 10
        );
      }

      this.hitNodes.push({
        id: client.id,
        kind: 'client',
        client,
        x: base.x,
        y: base.y - 16 * scale,
        r: Math.max(24, 30 * scale)
      });

      ctx.restore();
    }

    _drawClusterHub(cluster, cx, cy, scale) {
      const ctx = this.ctx;
      const base = this._project(cluster.x, 0, cluster.z, cx, cy, scale);
      this._drawBox3D(cx, cy, scale, cluster.x, 0, cluster.z, 36, 26, 36, {
        top: '#E2E8F0',
        front: '#CBD5E1',
        side: '#94A3B8',
        stroke: '#64748B'
      });
      const topPt = this._project(cluster.x, 32, cluster.z, cx, cy, scale);
      this._drawPillLabel(
        topPt.x,
        topPt.y - 6,
        `${cluster.label} (${cluster.members.length})`,
        this.isDark ? '#1E293B' : '#FFFFFF',
        this.isDark ? '#F1F5F9' : '#172033',
        '#8B1919'
      );
      this.hitNodes.push({
        id: cluster.id,
        kind: 'cluster',
        cluster,
        x: base.x,
        y: base.y - 14 * scale,
        r: 28
      });
    }

    _drawPillLabel(x, y, text, bg, fg, borderColor, dotColor) {
      const ctx = this.ctx;
      ctx.font = '600 11px Inter, -apple-system, BlinkMacSystemFont, sans-serif';
      const textW = ctx.measureText(text).width;
      const padX = dotColor ? 18 : 10;
      const w = textW + padX + 8;
      const h = 21;
      const rx = x - w / 2;
      const ry = y - h / 2;

      ctx.beginPath();
      ctx.roundRect(rx, ry, w, h, 6);
      ctx.fillStyle = bg;
      ctx.fill();
      if (borderColor) {
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }

      if (dotColor) {
        ctx.beginPath();
        ctx.arc(rx + 10, y, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = dotColor;
        ctx.fill();
      }

      ctx.fillStyle = fg;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, rx + (dotColor ? 18 : 9), y + 0.5);
    }

    _findHit(px, py) {
      for (let i = this.hitNodes.length - 1; i >= 0; i--) {
        const n = this.hitNodes[i];
        const dx = px - n.x;
        const dy = py - n.y;
        if (dx * dx + dy * dy <= n.r * n.r) {
          return n;
        }
      }
      return null;
    }

    _bindPointerEvents() {
      const c = this.canvas;
      c.addEventListener('contextmenu', (e) => e.preventDefault());

      c.addEventListener('mousedown', (e) => {
        this.dragMoved = false;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        this.dragMode = e.button === 2 || e.shiftKey ? 'pan' : 'rotate';
      });

      global.addEventListener('mousemove', (e) => {
        if (this.dragMode) {
          const dx = e.clientX - this.lastX;
          const dy = e.clientY - this.lastY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
            this.dragMoved = true;
          }
          if (this.dragMode === 'rotate') {
            this.yaw += dx * 0.008;
            this.pitch = Math.max(0.18, Math.min(1.25, this.pitch + dy * 0.006));
          } else {
            this.panX += dx;
            this.panY += dy;
          }
          this.lastX = e.clientX;
          this.lastY = e.clientY;
          return;
        }

        const rect = c.getBoundingClientRect();
        const hit = this._findHit(e.clientX - rect.left, e.clientY - rect.top);
        this.hoveredId = hit ? hit.id : null;
        c.style.cursor = hit ? 'pointer' : 'grab';

        if (this.tooltipEl) {
          if (hit && hit.kind === 'client') {
            const cl = hit.client;
            const evalRes = global.RAS_HEALTH.evaluateClientHealth(cl, this.thresholds);
            this.tooltipEl.classList.remove('hidden');
            this.tooltipEl.style.left = `${e.clientX - rect.left + 14}px`;
            this.tooltipEl.style.top = `${e.clientY - rect.top + 14}px`;
            this.tooltipEl.innerHTML = `
              <strong></strong>
              <div class="mono-text">${cl.ip} · ${evalRes.health.toUpperCase()}</div>
              <div>OS: ${cl.osVersion}</div>
              <div>${cl.status === 'online' ? `CPU ${cl.cpuPercent ?? '—'}% · RAM ${cl.memPercent ?? '—'}% · Disk ${cl.diskPercent ?? '—'}%` : `Last seen: ${cl.lastSeen}`}</div>
            `;
            this.tooltipEl.querySelector("strong").textContent = cl.hostname;
          } else {
            this.tooltipEl.classList.add('hidden');
          }
        }
      });

      global.addEventListener('mouseup', () => {
        this.dragMode = null;
      });

      c.addEventListener('click', (e) => {
        if (this.dragMoved) return;
        const rect = c.getBoundingClientRect();
        const hit = this._findHit(e.clientX - rect.left, e.clientY - rect.top);
        if (!hit) return;

        if (hit.kind === 'cluster') {
          this.clusterByGroup = false;
          return;
        }

        const now = Date.now();
        if (this.lastClickId === hit.id && now - this.lastClickTime < 340) {
          if (typeof this.callbacks.onOpenDetails === 'function') {
            this.callbacks.onOpenDetails(hit.client);
          }
          this.lastClickId = null;
          return;
        }
        this.lastClickId = hit.id;
        this.lastClickTime = now;

        if (typeof this.callbacks.onSelectClient === 'function') {
          this.callbacks.onSelectClient(hit.client, e.metaKey || e.ctrlKey || e.shiftKey);
        }
      });

      c.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.08 : 0.92;
          this.zoomBy(factor);
        },
        { passive: false }
      );
    }

    _startLoop() {
      const step = () => {
        this.tick += 1;
        this._render();
        this.animFrame = requestAnimationFrame(step);
      };
      this.animFrame = requestAnimationFrame(step);
    }
  }

  /**
   * Clean 2D SVG Fallback Topology Renderer.
   */
  function render2DNetwork(container, { clients, thresholds, selectedIds, primarySelectedId, onSelect }) {
    while (container.firstChild) container.removeChild(container.firstChild);
    if (!clients || clients.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state-box';
      empty.textContent = 'No client machines registered yet.';
      container.appendChild(empty);
      return;
    }

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 800 420');
    svg.setAttribute('class', 'topo-2d-svg');

    const cx = 400;
    const cy = 210;

    clients.forEach((c, idx) => {
      const angle = -Math.PI / 2 + (idx / clients.length) * Math.PI * 2;
      const rx = clients.length > 8 ? 290 : 240;
      const ry = clients.length > 8 ? 150 : 135;
      const nx = cx + Math.cos(angle) * rx;
      const ny = cy + Math.sin(angle) * ry;
      const evalRes = global.RAS_HEALTH.evaluateClientHealth(c, thresholds);
      const color = HEALTH_COLORS[evalRes.health] || HEALTH_COLORS.offline;

      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', String(cx));
      line.setAttribute('y1', String(cy));
      line.setAttribute('x2', String(nx));
      line.setAttribute('y2', String(ny));
      line.setAttribute('stroke', color);
      line.setAttribute('stroke-width', evalRes.connectivity === 'online' ? '2' : '1.5');
      if (evalRes.connectivity !== 'online') line.setAttribute('stroke-dasharray', '5,5');
      svg.appendChild(line);

      const g = document.createElementNS(ns, 'g');
      g.style.cursor = 'pointer';
      const isSel = selectedIds.has(c.id) || primarySelectedId === c.id;

      const rect = document.createElementNS(ns, 'rect');
      rect.setAttribute('x', String(nx - 66));
      rect.setAttribute('y', String(ny - 22));
      rect.setAttribute('width', '132');
      rect.setAttribute('height', '44');
      rect.setAttribute('rx', '8');
      rect.setAttribute('fill', isSel ? '#8B1919' : 'var(--bg-card)');
      rect.setAttribute('stroke', isSel ? '#641010' : color);
      rect.setAttribute('stroke-width', isSel ? '2' : '1.5');

      const txt = document.createElementNS(ns, 'text');
      txt.setAttribute('x', String(nx));
      txt.setAttribute('y', String(ny - 3));
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('font-size', '11');
      txt.setAttribute('font-weight', '700');
      txt.setAttribute('fill', isSel ? '#FFFFFF' : 'var(--text-primary)');
      txt.textContent = c.hostname.slice(0, 18);

      const sub = document.createElementNS(ns, 'text');
      sub.setAttribute('x', String(nx));
      sub.setAttribute('y', String(ny + 12));
      sub.setAttribute('text-anchor', 'middle');
      sub.setAttribute('font-size', '9.5');
      sub.setAttribute('fill', isSel ? '#FDF2F2' : 'var(--text-secondary)');
      sub.textContent = c.ip;

      g.append(rect, txt, sub);
      g.addEventListener('click', (e) => onSelect && onSelect(c, e.metaKey || e.ctrlKey || e.shiftKey));
      svg.appendChild(g);
    });

    // Central server node
    const hub = document.createElementNS(ns, 'rect');
    hub.setAttribute('x', String(cx - 64));
    hub.setAttribute('y', String(cy - 24));
    hub.setAttribute('width', '128');
    hub.setAttribute('height', '48');
    hub.setAttribute('rx', '8');
    hub.setAttribute('fill', '#8B1919');
    const hubTxt = document.createElementNS(ns, 'text');
    hubTxt.setAttribute('x', String(cx));
    hubTxt.setAttribute('y', String(cy + 4));
    hubTxt.setAttribute('text-anchor', 'middle');
    hubTxt.setAttribute('font-size', '12');
    hubTxt.setAttribute('font-weight', '700');
    hubTxt.setAttribute('fill', '#FFFFFF');
    hubTxt.textContent = 'ONGC Server';
    svg.append(hub, hubTxt);

    container.appendChild(svg);
  }

  global.RAS_TOPOLOGY = {
    NetworkTopology3D,
    render2DNetwork
  };
})(window);
