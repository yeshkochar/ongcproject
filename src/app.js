(function initOngcEnterprisePlatform(global) {
  'use strict';

  const api = global.RAS_API;
  const icons = global.RAS_ICONS;
  const healthLib = global.RAS_HEALTH;
  const chartsLib = global.RAS_CHARTS;
  const topoLib = global.RAS_TOPOLOGY;

  const QUICK_ACTIONS = [
    { label: 'Disk Usage', prompt: 'Check disk utilisation' },
    { label: 'CPU Usage', prompt: 'Show top 5 CPU processes' },
    { label: 'Memory Usage', prompt: 'Check memory usage' },
    { label: 'OS Info', prompt: 'Which OS is installed?' },
    { label: 'Network', prompt: 'Show network interfaces and IP' },
    { label: 'Uptime', prompt: 'Show system uptime and load' },
    { label: 'Processes', prompt: 'Show running processes' },
    { label: 'Listening Ports', prompt: 'List listening network ports' },
    { label: 'Service Status', prompt: 'Check sshd service status' }
  ];

  const AUTOCOMPLETE_SUGGESTIONS = [
    'Check disk utilisation',
    'Which OS is installed?',
    'Check memory usage',
    'Show system uptime and load',
    'Show top 5 CPU processes',
    'Show network interfaces and IP',
    'List listening network ports',
    'Is python installed?',
    'Check sshd service status',
    'Restart httpd service'
  ];

  const state = {
    activeView: 'dashboard',
    topoMode: '3d',
    theme: localStorage.getItem('ongc_theme') === 'dark' ? 'dark' : 'light',
    sidebarCollapsed: localStorage.getItem('ongc_sidebar_collapsed') === 'true',
    timeWindowSec: 3600,
    lastRefreshStr: '—',

    apiConnected: false,
    wsState: 'disconnected',
    currentUser: null,
    thresholds: Object.assign({}, healthLib.DEFAULT_THRESHOLDS),

    clients: [],
    groups: [],
    alerts: [],
    history: [],
    users: [],
    metricsByClient: {},

    selectedIds: new Set(),
    primarySelectedId: null,
    targetMode: 'selected', // 'selected' | 'all_online'
    kpiFilter: 'all',
    groupFilter: 'all',
    statusFilter: 'all',
    globalSearch: '',

    // Machines table state
    machinesSortKey: 'hostname',
    machinesSortAsc: true,
    machinesPage: 1,
    machinesPageSize: 10,
    machinesOsFilter: 'all',
    machinesHealthFilter: 'all',
    machinesChecked: new Set(),

    // Console state
    isSubmitting: false,
    consoleEntries: [],
    commandHistory: [],
    commandHistoryIdx: -1,

    // Drawer state
    drawerClientId: null,
    drawerTab: 'overview',

    // Command Centre state
    ccTab: 'machines',
    ccSearch: ''
  };

  let topo3d = null;

  const $ = (id) => document.getElementById(id);

  function hydrateIcons() {
    document.querySelectorAll('[data-icon]').forEach((el) => {
      el.innerHTML = icons.iconSvg(el.dataset.icon);
    });
    $('ico-global-search').innerHTML = icons.iconSvg('search');
    $('ico-refresh').innerHTML = icons.iconSvg('refresh');
    $('ico-bell').innerHTML = icons.iconSvg('bell');
    $('ico-collapse').innerHTML = icons.iconSvg(state.sidebarCollapsed ? 'chevron-right' : 'chevron-left');
    $('ico-theme').innerHTML = icons.iconSvg(state.theme === 'dark' ? 'sun' : 'moon');
  }

  function applyTheme(theme) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('ongc_theme', state.theme);
    $('ico-theme').innerHTML = icons.iconSvg(state.theme === 'dark' ? 'sun' : 'moon');
    if (topo3d) topo3d.setTheme(state.theme === 'dark');
  }

  function showToast(message) {
    const container = $('toast-container');
    const item = document.createElement('div');
    item.className = 'toast-item';
    item.textContent = message;
    container.appendChild(item);
    setTimeout(() => {
      item.remove();
    }, 3500);
  }

  function escapeHtml(text) {
    const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(text).replace(/[&<>"']/g, (character) => replacements[character]);
  }

  function normalizeClient(raw) {
    const num = (v) => (typeof v === 'number' && !Number.isNaN(v) ? v : null);
    let tags = [];
    try {
      tags = Array.isArray(raw.tags) ? raw.tags : JSON.parse(raw.tags_json || '[]');
    } catch (_) {
      tags = [];
    }
    return {
      id: raw.id || raw.client_id || raw.hostname,
      hostname: raw.display_name || raw.hostname || 'unknown',
      systemHostname: raw.hostname || 'unknown',
      displayName: raw.display_name || '',
      hiddenFromTopology: Boolean(raw.hidden_from_topology),
      ip: raw.ip || '—',
      osVersion: raw.os_version || 'Unknown OS',
      kernel: raw.kernel || '—',
      architecture: raw.architecture || '—',
      agentVersion: raw.agent_version || '—',
      status: String(raw.status || 'offline').toLowerCase() === 'online' ? 'online' : 'offline',
      lastSeen: raw.last_seen || '—',
      uptime: raw.uptime || '—',
      cpuPercent: num(raw.cpu_percent),
      memPercent: num(raw.memory_percent),
      diskPercent: num(raw.disk_percent),
      department: raw.department || '',
      location: raw.location || '',
      groupId: raw.group_id || '',
      tags
    };
  }

  function normalizeHistory(raw) {
    return {
      id: raw.id || String(Date.now()),
      timestamp: raw.timestamp || '—',
      admin: raw.admin || 'admin',
      clientId: raw.client_id || '',
      clientHostname: raw.client_hostname || '—',
      clientIp: raw.client_ip || '',
      requestText: raw.request_text || '',
      command: raw.generated_command || '',
      riskLevel: String(raw.risk_level || 'read_only').toLowerCase(),
      status: String(raw.status || 'success').toLowerCase(),
      durationMs: raw.duration_ms,
      exitCode: raw.exit_code,
      stdout: raw.stdout || '',
      stderr: raw.stderr || '',
      resultSummary: raw.result_summary || '—'
    };
  }

  function getClientEval(client) {
    return healthLib.evaluateClientHealth(client, state.thresholds);
  }

  function getFilteredClients() {
    const q = state.globalSearch.trim().toLowerCase();
    return state.clients.filter((c) => {
      if (state.groupFilter !== 'all' && c.groupId !== state.groupFilter) return false;
      const ev = getClientEval(c);
      if (state.statusFilter !== 'all' && ev.health !== state.statusFilter) return false;
      if (state.kpiFilter === 'online' && ev.connectivity !== 'online') return false;
      if (['warning', 'critical', 'offline'].includes(state.kpiFilter) && ev.health !== state.kpiFilter) {
        return false;
      }
      if (!q) return true;
      const hay = `${c.hostname} ${c.systemHostname} ${c.ip} ${c.osVersion} ${c.kernel} ${c.department} ${c.groupId}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function renderHeaderAndSidebar() {
    const pill = $('conn-pill');
    const txt = $('conn-pill-text');
    pill.className = `conn-pill ${state.apiConnected ? 'is-live' : 'is-off'}`;
    txt.textContent = state.apiConnected ? (state.wsState === 'connected' ? 'Live' : 'Connected') : 'Offline';

    $('header-last-refresh').textContent = `Synced: ${state.lastRefreshStr}`;
    $('dash-last-update').textContent = `Last update: ${state.lastRefreshStr}`;
    $('backend-banner').classList.toggle('hidden', state.apiConnected);

    $('sidebar-ws-dot').className = `conn-dot ${state.wsState === 'connected' ? 'is-live' : 'is-off'}`;
    $('sidebar-ws-text').textContent = state.wsState === 'connected' ? 'Live WebSocket' : 'Stream offline';

    $('nav-badge-machines').textContent = String(state.clients.length);
    $('nav-badge-audit').textContent = String(state.history.length);

    const activeAlerts = state.alerts.filter((a) => a.status === 'active').length;
    const bellBadge = $('notif-badge');
    const navAlertBadge = $('nav-badge-alerts');
    bellBadge.textContent = String(activeAlerts);
    navAlertBadge.textContent = String(activeAlerts);
    bellBadge.classList.toggle('hidden', activeAlerts === 0);
    navAlertBadge.classList.toggle('hidden', activeAlerts === 0);

    $('sidebar').classList.toggle('is-collapsed', state.sidebarCollapsed);
  }

  function renderKpis() {
    let online = 0;
    let warning = 0;
    let critical = 0;
    let offline = 0;

    state.clients.forEach((c) => {
      const ev = getClientEval(c);
      if (ev.connectivity === 'online') online += 1;
      if (ev.health === 'warning') warning += 1;
      else if (ev.health === 'critical') critical += 1;
      else if (ev.health === 'offline') offline += 1;
    });

    $('kpi-total').textContent = String(state.clients.length);
    $('kpi-online').textContent = String(online);
    $('kpi-warning').textContent = String(warning);
    $('kpi-critical').textContent = String(critical);
    $('kpi-offline').textContent = String(offline);

    document.querySelectorAll('.kpi-card[data-kpi-filter]').forEach((btn) => {
      btn.classList.toggle('is-filtered', btn.dataset.kpiFilter === state.kpiFilter && state.kpiFilter !== 'all');
    });
  }

  function renderTopology() {
    const filtered = getFilteredClients().filter((client) => !client.hiddenFromTopology);
    if (topo3d) {
      topo3d.setData({
        clients: filtered,
        groups: state.groups,
        thresholds: state.thresholds,
        selectedIds: state.selectedIds,
        primarySelectedId: state.primarySelectedId,
        highlightedQuery: state.globalSearch,
        clusterByGroup: $('topo-cluster').classList.contains('is-active')
      });
    }

    if (state.topoMode === '2d') {
      topoLib.render2DNetwork($('topo-2d-wrap'), {
        clients: filtered,
        thresholds: state.thresholds,
        selectedIds: state.selectedIds,
        primarySelectedId: state.primarySelectedId,
        onSelect: handleClientSelect
      });
    }

    const tbody = $('topo-table-body');
    tbody.innerHTML = '';
    filtered.forEach((c) => {
      const ev = getClientEval(c);
      const isOff = ev.connectivity !== 'online';
      const tr = document.createElement('tr');
      tr.style.cursor = 'pointer';
      tr.innerHTML = `
        <td><span class="badge badge-${ev.health}">${ev.health}</span></td>
        <td class="mono-text">${escapeHtml(c.hostname)}</td>
        <td class="mono-text">${c.ip}</td>
        <td>${c.osVersion}</td>
        <td class="mono-text tabular">${isOff ? 'Offline' : (c.cpuPercent ?? '—') + '%'}</td>
        <td class="mono-text tabular">${isOff ? 'Offline' : (c.memPercent ?? '—') + '%'}</td>
        <td class="mono-text tabular">${isOff ? 'Offline' : (c.diskPercent ?? '—') + '%'}</td>
        <td>${c.lastSeen}</td>
      `;
      tr.addEventListener('click', () => handleClientSelect(c, false));
      tr.addEventListener('dblclick', () => openMachineDrawer(c.id));
      tbody.appendChild(tr);
    });
  }

  function handleClientSelect(client, multi) {
    if (multi) {
      if (state.selectedIds.has(client.id)) {
        state.selectedIds.delete(client.id);
      } else {
        state.selectedIds.add(client.id);
      }
      state.primarySelectedId = client.id;
    } else {
      state.selectedIds.clear();
      state.selectedIds.add(client.id);
      state.primarySelectedId = client.id;
    }
    state.targetMode = 'selected';
    $('console-target-mode').value = 'selected';
    renderAll();
    fetchSelectedClientMetrics();
  }

  async function fetchSelectedClientMetrics() {
    const cid = state.primarySelectedId;
    if (!cid || !state.apiConnected) return;
    try {
      const samples = await api.getClientMetrics(cid, state.timeWindowSec);
      state.metricsByClient[cid] = samples;
      renderRow4Performance();
      renderKpis();
      if (state.drawerClientId === cid) renderDrawerBody();
    } catch (_) {}
  }

  function getConsoleTargets() {
    if (state.targetMode === 'all_online') {
      return state.clients.filter((c) => c.status === 'online');
    }
    return state.clients.filter((c) => state.selectedIds.has(c.id) || c.id === state.primarySelectedId);
  }

  function renderConsoleTargets() {
    const targets = getConsoleTargets();
    const wrap = $('console-target-chips');
    wrap.innerHTML = '';

    if (targets.length === 0) {
      wrap.innerHTML = '<span class="sub-stamp">No target selected</span>';
    } else if (state.targetMode === 'all_online') {
      const chip = document.createElement('span');
      chip.className = 'target-chip';
      chip.textContent = `All Online (${targets.length})`;
      wrap.appendChild(chip);
    } else {
      targets.slice(0, 4).forEach((t) => {
        const chip = document.createElement('span');
        chip.className = 'target-chip mono-text';
        chip.textContent = t.hostname;
        wrap.appendChild(chip);
      });
      if (targets.length > 4) {
        const more = document.createElement('span');
        more.className = 'target-chip';
        more.textContent = `+${targets.length - 4} more`;
        wrap.appendChild(more);
      }
    }

    const hasOnline = targets.some((t) => t.status === 'online');
    $('console-send-btn').disabled = !state.apiConnected || !hasOnline || state.isSubmitting;
  }

  function buildStructuredElement(item) {
    const client = state.clients.find((c) => c.id === item.client_id || c.hostname === item.client_hostname);
    const parsed = healthLib.parseStructuredResult(item, client);
    if (!parsed) return null;

    const card = document.createElement('div');
    card.className = 'structured-card';

    if (parsed.type === 'disk') {
      const highCount = parsed.volumes.filter((v) => v.percent >= state.thresholds.disk_warning).length;
      const summary = document.createElement('div');
      summary.innerHTML = `<strong>${parsed.primary.percent}% used</strong> on <code>${parsed.primary.mount}</code> (${parsed.primary.used} / ${parsed.primary.size} · ${parsed.primary.avail} free)${highCount ? ` · <span class="badge badge-warning">${highCount} volume(s) &ge; ${state.thresholds.disk_warning}%</span>` : ''}`;
      card.appendChild(summary);

      parsed.volumes.slice(0, 4).forEach((v) => {
        const cls = healthLib.metricColorClass(v.percent, 'disk', state.thresholds);
        const row = document.createElement('div');
        row.className = 'vol-row';
        row.innerHTML = `
          <div class="vol-top mono-text"><span>${v.mount}</span><span>${v.used} / ${v.size} (${v.percent}%)</span></div>
          <div class="prog-track"><div class="prog-fill prog-${cls}" style="width:${v.percent}%"></div></div>
        `;
        card.appendChild(row);
      });
    } else if (parsed.type === 'os') {
      card.innerHTML = `
        <div><strong>OS:</strong> ${parsed.osName}</div>
        <div><strong>Version:</strong> ${parsed.version}</div>
        <div class="mono-text"><strong>Kernel:</strong> ${parsed.kernel} · <strong>Arch:</strong> ${parsed.arch}</div>
        <div class="mono-text"><strong>Hostname:</strong> ${escapeHtml(parsed.hostname)}</div>
      `;
    } else if (parsed.type === 'memory') {
      card.innerHTML = `
        <div><strong>Memory:</strong> ${parsed.used} used / ${parsed.total} total (${parsed.free} free)</div>
      `;
    }
    return card;
  }

  function renderConsoleThread() {
    const thread = $('console-thread');
    thread.innerHTML = '';

    if (state.consoleEntries.length === 0 && !state.isSubmitting) {
      thread.innerHTML =
        '<div class="empty-state-box">Select one or more online machines and run a quick action or natural-language command.</div>';
      return;
    }

    state.consoleEntries.forEach((entry) => {
      if (entry.role === 'operator') {
        const div = document.createElement('div');
        div.className = 'c-msg-op';
        div.textContent = entry.text;
        thread.appendChild(div);
        return;
      }

      const box = document.createElement('div');
      box.className = 'c-msg-res';

      const head = document.createElement('div');
      head.style.display = 'flex';
      head.style.justifyContent = 'space-between';
      head.style.alignItems = 'center';
      head.style.gap = '6px';
      head.innerHTML = `<strong class="mono-text">${entry.title}</strong><span class="badge badge-${entry.status}">${entry.status}</span>`;
      box.appendChild(head);

      if (entry.summaryLine) {
        const sum = document.createElement('div');
        sum.textContent = entry.summaryLine;
        box.appendChild(sum);
      }

      if (entry.items) {
        entry.items.forEach((item) => {
          const itemWrap = document.createElement('div');
          const structured = buildStructuredElement(item);
          if (structured) {
            itemWrap.appendChild(structured);
          } else if (item.summary) {
            const p = document.createElement('div');
            p.textContent = `${item.client_hostname || ''}: ${item.summary}`;
            itemWrap.appendChild(p);
          }

          if (item.stdout || item.stderr) {
            const rawBtn = document.createElement('button');
            rawBtn.type = 'button';
            rawBtn.className = 'raw-toggle';
            rawBtn.textContent = 'View Raw Output ▸';

            const pre = document.createElement('pre');
            pre.className = 'raw-pre mono-text hidden';
            pre.textContent = item.stdout || item.stderr;

            rawBtn.addEventListener('click', () => {
              const hidden = pre.classList.toggle('hidden');
              rawBtn.textContent = hidden ? 'View Raw Output ▸' : 'Hide Raw Output ▾';
            });
            itemWrap.append(rawBtn, pre);
          }
          box.appendChild(itemWrap);
        });
      }

      if (entry.pendingId && !entry.resolved) {
        const editWrap = document.createElement('div');
        editWrap.className = 'cmd-edit-wrap';
        const editLbl = document.createElement('label');
        editLbl.className = 'cmd-edit-label';
        editLbl.textContent = 'Command to execute (editable):';
        const editInput = document.createElement('input');
        editInput.type = 'text';
        editInput.className = 'cmd-edit-input mono-text';
        editInput.value = entry.proposedCommand || '';
        editWrap.append(editLbl, editInput);
        box.appendChild(editWrap);

        const actions = document.createElement('div');
        actions.className = 'sys-banner-actions';
        const appBtn = document.createElement('button');
        appBtn.type = 'button';
        appBtn.className = 'btn-maroon btn-sm';
        appBtn.textContent = 'Approve & Execute';
        appBtn.addEventListener('click', () => handleApproval(entry, true, editInput.value.trim()));

        const canBtn = document.createElement('button');
        canBtn.type = 'button';
        canBtn.className = 'btn-outline btn-sm';
        canBtn.textContent = 'Cancel';
        canBtn.addEventListener('click', () => handleApproval(entry, false));
        actions.append(appBtn, canBtn);
        box.appendChild(actions);
      }

      const meta = document.createElement('div');
      meta.className = 'sub-stamp mono-text';
      meta.style.display = 'flex';
      meta.style.justifyContent = 'space-between';
      meta.innerHTML = `<span>${entry.timestamp || ''} ${entry.durationMs != null ? `· ${entry.durationMs}ms` : ''}</span>`;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'link-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        const txt = (entry.items || []).map((i) => `${i.client_hostname}\n${i.stdout || i.stderr || i.summary}`).join('\n---\n');
        await navigator.clipboard.writeText(txt || entry.summaryLine || '');
        showToast('Copied execution output.');
      });
      meta.appendChild(copyBtn);
      box.appendChild(meta);

      thread.appendChild(box);
    });

    if (state.isSubmitting) {
      const w = document.createElement('div');
      w.className = 'c-working';
      w.innerHTML = '<span class="spinner"></span><span>Working... translating command and executing on target(s).</span>';
      thread.appendChild(w);
    }

    thread.scrollTop = thread.scrollHeight;
  }

  function renderRow4Performance() {
    const client = state.clients.find((c) => c.id === state.primarySelectedId) || state.clients[0];
    const grid = $('row4-charts-grid');
    grid.innerHTML = '';

    if (!client) {
      $('row4-title').textContent = 'Selected Machine Performance';
      $('row4-sub').textContent = 'No machines available';
      $('open-details-btn').classList.add('hidden');
      return;
    }

    const ev = getClientEval(client);
    $('row4-title').textContent = `Performance · ${client.hostname}`;
    $('row4-sub').textContent =
      ev.connectivity === 'online'
        ? `${client.osVersion} · Kernel ${client.kernel} · Last heartbeat ${client.lastSeen}`
        : `Offline — last known heartbeat ${client.lastSeen}`;
    $('open-details-btn').classList.remove('hidden');

    const samples = state.metricsByClient[client.id] || [];
    const c1 = document.createElement('div');
    const c2 = document.createElement('div');
    const c3 = document.createElement('div');
    grid.append(c1, c2, c3);

    chartsLib.renderTimeSeriesChart(c1, {
      title: 'CPU',
      unit: '%',
      samples,
      valueKey: 'cpu_percent',
      color: '#2563EB',
      warningThreshold: state.thresholds.cpu_warning
    });
    chartsLib.renderTimeSeriesChart(c2, {
      title: 'Memory',
      unit: '%',
      samples,
      valueKey: 'memory_percent',
      color: '#0D9488',
      warningThreshold: state.thresholds.ram_warning
    });
    chartsLib.renderTimeSeriesChart(c3, {
      title: 'Disk',
      unit: '%',
      samples,
      valueKey: 'disk_percent',
      color: '#7C3AED',
      warningThreshold: state.thresholds.disk_warning,
      criticalThreshold: state.thresholds.disk_critical
    });
  }

  function renderRow5Lists() {
    const alertsWrap = $('row5-alerts-list');
    alertsWrap.innerHTML = '';
    const recentAlerts = state.alerts.slice(0, 5);
    if (recentAlerts.length === 0) {
      alertsWrap.innerHTML = '<div class="empty-state-box">No active alerts.</div>';
    } else {
      recentAlerts.forEach((a) => {
        const row = document.createElement('div');
        row.className = 'compact-row';
        row.innerHTML = `
          <div><span class="badge badge-${a.severity}">${a.severity}</span> <strong class="mono-text">${a.client_hostname}</strong> · ${a.description}</div>
          <span class="badge badge-${a.status}">${a.status}</span>
        `;
        alertsWrap.appendChild(row);
      });
    }

    const auditWrap = $('row5-audit-list');
    auditWrap.innerHTML = '';
    const recentAudit = state.history.slice(0, 5);
    if (recentAudit.length === 0) {
      auditWrap.innerHTML = '<div class="empty-state-box">No administrative activity logged yet.</div>';
    } else {
      recentAudit.forEach((h) => {
        const row = document.createElement('div');
        row.className = 'compact-row';
        row.innerHTML = `
          <div><strong class="mono-text">${h.clientHostname}</strong> · ${h.requestText}</div>
          <span class="badge badge-${h.status}">${h.status}</span>
        `;
        auditWrap.appendChild(row);
      });
    }
  }

  function renderMachinesTable() {
    const osFilter = $('machines-os-filter').value;
    const hFilter = $('machines-status-filter').value;
    const q = state.globalSearch.trim().toLowerCase();

    let rows = state.clients.filter((c) => {
      if (osFilter !== 'all' && !c.osVersion.includes(osFilter)) return false;
      const ev = getClientEval(c);
      if (hFilter !== 'all' && ev.health !== hFilter) return false;
      if (q && !`${c.hostname} ${c.systemHostname} ${c.ip} ${c.osVersion} ${c.kernel}`.toLowerCase().includes(q)) return false;
      return true;
    });

    rows.sort((a, b) => {
      const va = a[state.machinesSortKey] ?? '';
      const vb = b[state.machinesSortKey] ?? '';
      if (va < vb) return state.machinesSortAsc ? -1 : 1;
      if (va > vb) return state.machinesSortAsc ? 1 : -1;
      return 0;
    });

    const totalPages = Math.max(1, Math.ceil(rows.length / state.machinesPageSize));
    if (state.machinesPage > totalPages) state.machinesPage = totalPages;
    const slice = rows.slice((state.machinesPage - 1) * state.machinesPageSize, state.machinesPage * state.machinesPageSize);

    const tbody = $('machines-tbody');
    tbody.innerHTML = '';
    slice.forEach((c) => {
      const ev = getClientEval(c);
      const isOff = ev.connectivity !== 'online';
      const tr = document.createElement('tr');
      const cbTd = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state.machinesChecked.has(c.id);
      cb.addEventListener('change', () => {
        if (cb.checked) state.machinesChecked.add(c.id);
        else state.machinesChecked.delete(c.id);
        renderMachinesBulkBar();
      });
      cbTd.appendChild(cb);

      const barCell = (val, kind) => {
        if (isOff || typeof val !== 'number') return '<span class="sub-stamp">Offline / —</span>';
        const cls = healthLib.metricColorClass(val, kind, state.thresholds);
        return `<div class="vol-row"><span class="mono-text tabular">${val}%</span><div class="prog-track"><div class="prog-fill prog-${cls}" style="width:${val}%"></div></div></div>`;
      };

      tr.appendChild(cbTd);
      tr.insertAdjacentHTML(
        'beforeend',
        `
        <td class="mono-text">${escapeHtml(c.hostname)}</td>
        <td class="mono-text">${c.ip}</td>
        <td>${c.osVersion}</td>
        <td class="mono-text">${c.kernel}</td>
        <td>${barCell(c.cpuPercent, 'cpu')}</td>
        <td>${barCell(c.memPercent, 'ram')}</td>
        <td>${barCell(c.diskPercent, 'disk')}</td>
        <td>${c.uptime}</td>
        <td>${c.lastSeen}</td>
        <td><span class="badge badge-${ev.health}">${ev.health}</span></td>
        <td><button type="button" class="btn-outline btn-sm" data-inspect="${c.id}">Details</button></td>
      `
      );
      tr.querySelector('[data-inspect]').addEventListener('click', () => openMachineDrawer(c.id));
      tbody.appendChild(tr);
    });

    $('machines-pagination').innerHTML = `<span>Showing ${slice.length} of ${rows.length} machines</span><div>Page ${state.machinesPage} / ${totalPages}</div>`;
    renderMachinesBulkBar();
  }

  function renderMachinesBulkBar() {
    const bar = $('machines-bulk-bar');
    bar.classList.toggle('hidden', state.machinesChecked.size === 0);
    $('machines-bulk-count').textContent = `${state.machinesChecked.size} machine(s) selected`;
  }

  function renderAlertsView() {
    const sev = $('alerts-sev-filter').value;
    const st = $('alerts-status-filter').value;
    const tbody = $('alerts-tbody');
    tbody.innerHTML = '';
    const filtered = state.alerts.filter((a) => (sev === 'all' || a.severity === sev) && (st === 'all' || a.status === st));
    filtered.forEach((a) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="badge badge-${a.severity}">${a.severity}</span></td>
        <td class="mono-text">${a.client_hostname}</td>
        <td>${a.metric}</td>
        <td>${a.description}</td>
        <td class="mono-text">${a.created_at}</td>
        <td><span class="badge badge-${a.status}">${a.status}</span></td>
        <td></td>
      `;
      if (a.status === 'active') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-outline btn-sm';
        btn.textContent = 'Acknowledge';
        btn.addEventListener('click', async () => {
          await api.acknowledgeAlert(a.id);
          await syncAll();
          showToast('Alert acknowledged.');
        });
        tr.lastElementChild.appendChild(btn);
      }
      tbody.appendChild(tr);
    });
  }

  function renderGroupsView() {
    const sel = $('dash-group-filter');
    const curVal = sel.value;
    sel.innerHTML = '<option value="all">All Groups</option>';
    state.groups.forEach((g) => {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = `${g.name} (${g.category})`;
      sel.appendChild(opt);
    });
    sel.value = curVal;

    const grid = $('groups-grid');
    grid.innerHTML = '';
    if (state.groups.length === 0) {
      grid.innerHTML = '<div class="card empty-state-box">No machine groups created yet.</div>';
      return;
    }
    state.groups.forEach((g) => {
      const members = state.clients.filter((c) => c.groupId === g.id);
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="card-head-row">
          <div><h3 class="card-h3">${g.name}</h3><span class="sub-stamp">${g.category} · ${members.length} machine(s)</span></div>
          <div class="sys-banner-actions">
            <button type="button" class="btn-outline btn-sm" data-run-grp="${g.id}">Run on Group</button>
            <button type="button" class="btn-outline btn-sm" data-del-grp="${g.id}">Delete</button>
          </div>
        </div>
      `;
      card.querySelector('[data-run-grp]').addEventListener('click', () => {
        state.selectedIds = new Set(members.map((m) => m.id));
        state.targetMode = 'selected';
        switchView('dashboard');
        renderConsoleTargets();
      });
      card.querySelector('[data-del-grp]').addEventListener('click', async () => {
        await api.deleteGroup(g.id);
        await syncAll();
        showToast('Group deleted.');
      });
      grid.appendChild(card);
    });
  }

  function renderAuditView() {
    const q = $('audit-search').value.trim().toLowerCase();
    const st = $('audit-status-filter').value;
    const tbody = $('audit-tbody');
    tbody.innerHTML = '';
    state.history
      .filter((h) => (st === 'all' || h.status === st) && (!q || `${h.clientHostname} ${h.admin} ${h.requestText} ${h.command}`.toLowerCase().includes(q)))
      .forEach((h) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td class="mono-text">${h.timestamp}</td>
          <td>${h.admin}</td>
          <td class="mono-text">${h.clientHostname}</td>
          <td>${h.requestText}</td>
          <td><code>${h.command || '—'}</code></td>
          <td class="mono-text">${h.durationMs != null ? h.durationMs + 'ms' : '—'}</td>
          <td><span class="badge badge-${h.status}">${h.status}</span></td>
          <td>${h.resultSummary}</td>
        `;
        tbody.appendChild(tr);
      });
  }

  function renderUsersView() {
    const tbody = $('users-tbody');
    tbody.innerHTML = '';
    state.users.forEach((u) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${u.id}</td><td class="mono-text">${u.username}</td><td>${u.role}</td><td class="mono-text">${u.created_at}</td><td></td>`;
      if (state.currentUser && u.username !== state.currentUser.username) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-outline btn-sm';
        btn.textContent = 'Remove';
        btn.addEventListener('click', async () => {
          await api.deleteUser(u.username);
          await syncAll();
          showToast(`Removed user ${u.username}`);
        });
        tr.lastElementChild.appendChild(btn);
      }
      tbody.appendChild(tr);
    });
  }

  function renderReportsView() {
    const online = state.clients.filter((c) => c.status === 'online').length;
    const activeAlerts = state.alerts.filter((a) => a.status === 'active').length;
    $('report-summary-card').innerHTML = `
      <h3 class="card-h3">ONGC Infrastructure Fleet Summary</h3>
      <p class="sub-stamp">Generated at ${state.lastRefreshStr}</p>
      <p>Total Registered Machines: <strong>${state.clients.length}</strong> · Online: <strong>${online}</strong> · Active Alerts: <strong>${activeAlerts}</strong> · Total Audit Records: <strong>${state.history.length}</strong></p>
    `;
  }

  function openMachineDrawer(clientId) {
    const client = state.clients.find((item) => item.id === clientId);
    if (!client) return;
    state.drawerClientId = clientId;
    $('machine-display-name').value = client.displayName;
    $('machine-display-name').placeholder = client.systemHostname;
    $('machine-hide-topology').checked = client.hiddenFromTopology;
    $('machine-drawer').classList.remove('hidden');
    renderDrawerBody();
    fetchSelectedClientMetrics();
  }

  function renderDrawerBody() {
    const c = state.clients.find((cl) => cl.id === state.drawerClientId);
    if (!c) return;
    $('drawer-host-title').textContent = c.hostname;
    $('machine-display-form').classList.toggle('hidden', state.drawerTab !== 'overview');
    const body = $('drawer-body');
    body.innerHTML = '';
    const ev = getClientEval(c);

    if (state.drawerTab === 'overview') {
      body.innerHTML = `
        <div class="structured-card">
          <div><strong>Hostname:</strong> <span class="mono-text">${escapeHtml(c.systemHostname)}</span></div>
          <div><strong>IP Address:</strong> <span class="mono-text">${c.ip}</span></div>
          <div><strong>Machine ID:</strong> <span class="mono-text">${c.id}</span></div>
          <div><strong>Operating System:</strong> ${c.osVersion}</div>
          <div><strong>Kernel Version:</strong> <span class="mono-text">${c.kernel}</span></div>
          <div><strong>Uptime:</strong> ${c.uptime}</div>
          <div><strong>Last Heartbeat:</strong> ${c.lastSeen}</div>
          <div><strong>Agent Version:</strong> <span class="mono-text">${c.agentVersion}</span></div>
          <div><strong>Status:</strong> <span class="badge badge-${ev.health}">${ev.health}</span></div>
        </div>
      `;
    } else if (state.drawerTab === 'performance') {
      const samples = state.metricsByClient[c.id] || [];
      const wrap = document.createElement('div');
      wrap.className = 'settings-form';
      const d1 = document.createElement('div');
      const d2 = document.createElement('div');
      const d3 = document.createElement('div');
      wrap.append(d1, d2, d3);
      body.appendChild(wrap);
      chartsLib.renderTimeSeriesChart(d1, { title: 'CPU Utilisation', unit: '%', samples, valueKey: 'cpu_percent', color: '#16A34A', warningThreshold: state.thresholds.cpu_warning });
      chartsLib.renderTimeSeriesChart(d2, { title: 'Memory Utilisation', unit: '%', samples, valueKey: 'memory_percent', color: '#2563EB', warningThreshold: state.thresholds.ram_warning });
      chartsLib.renderTimeSeriesChart(d3, { title: 'Disk Utilisation', unit: '%', samples, valueKey: 'disk_percent', color: '#8B1919', warningThreshold: state.thresholds.disk_warning, criticalThreshold: state.thresholds.disk_critical });
    } else if (state.drawerTab === 'history') {
      state.history.filter((h) => h.clientId === c.id).slice(0, 15).forEach((h) => {
        const row = document.createElement('div');
        row.className = 'compact-row';
        row.innerHTML = `<div><code>${h.command || h.requestText}</code></div><span class="badge badge-${h.status}">${h.status}</span>`;
        body.appendChild(row);
      });
    } else if (state.drawerTab === 'alerts') {
      state.alerts.filter((a) => a.client_id === c.id).forEach((a) => {
        const row = document.createElement('div');
        row.className = 'compact-row';
        row.innerHTML = `<div>${a.description}</div><span class="badge badge-${a.status}">${a.status}</span>`;
        body.appendChild(row);
      });
    }
  }

  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll('.view-panel').forEach((v) => v.classList.add('hidden'));
    const target = $(`view-${viewName}`);
    if (target) target.classList.remove('hidden');

    document.querySelectorAll('.nav-item[data-view]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.view === viewName);
    });

    // Move topology / console cards cleanly when switching to full views
    if (viewName === 'topology') {
      $('full-topo-host').appendChild($('topology-card'));
    } else if (viewName === 'dashboard') {
      const leftCol = $('dash-left-col');
      leftCol.insertBefore($('topology-card'), leftCol.firstChild);
      const split = $('dash-split-row');
      split.appendChild($('console-panel'));
    } else if (viewName === 'console') {
      renderCommandCentre();
    } else if (viewName === 'performance') {
      renderPerformanceView();
    } else if (viewName === 'reports') {
      renderReportsView();
    }
  }

  function renderPerformanceView() {
    const sel = $('perf-machine-select');
    sel.innerHTML = '';
    state.clients.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = `${c.hostname} (${c.ip})`;
      sel.appendChild(opt);
    });
    if (state.primarySelectedId) sel.value = state.primarySelectedId;
    const targetId = sel.value || (state.clients[0] && state.clients[0].id);
    const grid = $('perf-charts-container');
    grid.innerHTML = '';
    if (!targetId) return;
    const samples = state.metricsByClient[targetId] || [];
    const d1 = document.createElement('div');
    const d2 = document.createElement('div');
    const d3 = document.createElement('div');
    grid.append(d1, d2, d3);
    chartsLib.renderTimeSeriesChart(d1, { title: 'CPU Utilisation', unit: '%', samples, valueKey: 'cpu_percent', color: '#16A34A', warningThreshold: state.thresholds.cpu_warning });
    chartsLib.renderTimeSeriesChart(d2, { title: 'Memory Utilisation', unit: '%', samples, valueKey: 'memory_percent', color: '#2563EB', warningThreshold: state.thresholds.ram_warning });
    chartsLib.renderTimeSeriesChart(d3, { title: 'Disk Utilisation', unit: '%', samples, valueKey: 'disk_percent', color: '#8B1919', warningThreshold: state.thresholds.disk_warning, criticalThreshold: state.thresholds.disk_critical });
  }

  function buildDiskDonutSvg(percent) {
    const r = 30;
    const c = 2 * Math.PI * r;
    const dash = (Math.min(100, Math.max(0, percent)) / 100) * c;
    const color = percent >= state.thresholds.disk_critical ? '#DC2626' : percent >= state.thresholds.disk_warning ? '#F59E0B' : '#8B1919';
    return `
      <svg class="cc-disk-donut" viewBox="0 0 80 80">
        <circle cx="40" cy="40" r="${r}" fill="none" stroke="var(--border)" stroke-width="8"/>
        <circle cx="40" cy="40" r="${r}" fill="none" stroke="${color}" stroke-width="8" stroke-linecap="round"
          stroke-dasharray="${dash} ${c - dash}" transform="rotate(-90 40 40)"/>
        <text x="40" y="39" text-anchor="middle" font-size="14" font-weight="800" fill="var(--text-primary)">${percent}%</text>
        <text x="40" y="51" text-anchor="middle" font-size="8.5" fill="var(--text-secondary)">Used</text>
      </svg>
    `;
  }

  function renderCommandCentre() {
    const list = $('cc-target-list');
    if (!list) return;
    list.innerHTML = '';

    const q = state.ccSearch.trim().toLowerCase();
    if (state.ccTab === 'machines') {
      const rows = state.clients.filter((c) => !q || `${c.hostname} ${c.ip} ${c.osVersion}`.toLowerCase().includes(q));
      if (rows.length === 0) {
        list.innerHTML = '<div class="empty-state-box">No machines match.</div>';
      } else {
        rows.forEach((c) => {
          const ev = getClientEval(c);
          const isSel = !state.targetAllOnline && (state.selectedIds.has(c.id) || state.primarySelectedId === c.id);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `cc-target-row${isSel ? ' is-selected' : ''}`;
          btn.innerHTML = `
            <span class="lg-dot lg-${ev.health}"></span>
            <div class="cc-target-info">
              <span class="cc-target-host mono-text">${escapeHtml(c.hostname)}</span>
              <span class="cc-target-sub">${c.osVersion} · ${c.ip}</span>
            </div>
            ${isSel ? '<span class="cc-check-circle">&#10003;</span>' : ''}
          `;
          btn.addEventListener('click', (e) => {
            state.targetMode = 'selected';
            handleClientSelect(c, e.metaKey || e.ctrlKey || e.shiftKey);
          });
          list.appendChild(btn);
        });
      }
    } else if (state.ccTab === 'groups') {
      if (state.groups.length === 0) {
        list.innerHTML = '<div class="empty-state-box">No groups created yet.</div>';
      } else {
        state.groups.forEach((g) => {
          const members = state.clients.filter((c) => c.groupId === g.id);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'cc-target-row';
          btn.innerHTML = `
            <div class="cc-target-info">
              <span class="cc-target-host">${g.name}</span>
              <span class="cc-target-sub">${g.category} · ${members.length} machine(s)</span>
            </div>
          `;
          btn.addEventListener('click', () => {
            state.targetMode = 'selected';
            state.selectedIds = new Set(members.map((m) => m.id));
            state.primarySelectedId = members[0] ? members[0].id : null;
            renderAll();
          });
          list.appendChild(btn);
        });
      }
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cc-target-row${state.targetMode === 'all_online' ? ' is-selected' : ''}`;
      const onlineCount = state.clients.filter((c) => c.status === 'online').length;
      btn.innerHTML = `
        <span class="lg-dot lg-healthy"></span>
        <div class="cc-target-info">
          <span class="cc-target-host">All Online Machines</span>
          <span class="cc-target-sub">${onlineCount} active host(s)</span>
        </div>
      `;
      btn.addEventListener('click', () => {
        state.targetMode = 'all_online';
        $('console-target-mode').value = 'all_online';
        renderAll();
      });
      list.appendChild(btn);
    }

    // Selected Target Card
    const selBox = $('cc-selected-details');
    const primary = state.clients.find((c) => c.id === state.primarySelectedId) || state.clients[0];
    if (!primary) {
      selBox.innerHTML = '<div class="empty-state-box">No target selected</div>';
    } else {
      const ev = getClientEval(primary);
      const isOff = ev.connectivity !== 'online';
      selBox.innerHTML = `
        <div class="cc-sel-head">
          <strong class="mono-text">${escapeHtml(primary.hostname)}</strong>
          <span class="badge badge-${ev.health}">${ev.health}</span>
        </div>
        <div class="cc-sel-row"><span>OS</span><span>${primary.osVersion}</span></div>
        <div class="cc-sel-row"><span>Kernel</span><span class="mono-text">${primary.kernel}</span></div>
        <div class="cc-sel-row"><span>IP</span><span class="mono-text">${primary.ip}</span></div>
        <div class="cc-sel-row"><span>Uptime</span><span>${primary.uptime}</span></div>
        <div class="cc-sel-row"><span>Resources</span><span class="mono-text">${isOff ? 'Offline' : `RAM ${primary.memPercent ?? '—'}% · Disk ${primary.diskPercent ?? '—'}%`}</span></div>
        <button type="button" id="cc-all-online-btn" class="btn-outline btn-sm" style="margin-top:4px;">&#8644; Target All Online</button>
      `;
      $('cc-all-online-btn').addEventListener('click', () => {
        state.targetMode = state.targetMode === 'all_online' ? 'selected' : 'all_online';
        $('console-target-mode').value = state.targetMode;
        renderAll();
      });
    }

    // Active chips & Execute button
    const targets = getConsoleTargets();
    const chips = $('cc-active-chips');
    chips.innerHTML = '';
    if (state.targetMode === 'all_online') {
      chips.innerHTML = `<span class="target-chip">All Online (${targets.length})</span>`;
    } else if (targets.length === 0) {
      chips.innerHTML = '<span class="sub-stamp">None</span>';
    } else {
      targets.slice(0, 4).forEach((t) => {
        const sp = document.createElement('span');
        sp.className = 'target-chip mono-text';
        sp.textContent = t.hostname;
        chips.appendChild(sp);
      });
    }
    const hasOnline = targets.some((t) => t.status === 'online');
    $('cc-execute-btn').disabled = !state.apiConnected || !hasOnline || state.isSubmitting;

    // Thread rendering
    const thread = $('cc-thread');
    thread.innerHTML = '';
    if (state.consoleEntries.length === 0 && !state.isSubmitting) {
      thread.innerHTML = '<div class="empty-state-box">Select a target on the left and run a quick action or natural-language command below.</div>';
      return;
    }

    state.consoleEntries.forEach((entry) => {
      if (entry.role === 'operator') {
        const row = document.createElement('div');
        row.className = 'cc-op-row';
        row.innerHTML = `
          <span class="cc-op-avatar">OP</span>
          <div class="cc-op-bubble">${entry.text}</div>
          <span class="cc-time">${entry.timestamp || ''}</span>
        `;
        thread.appendChild(row);
        return;
      }

      const row = document.createElement('div');
      row.className = 'cc-res-row';
      const ico = document.createElement('span');
      ico.className = 'cc-badge-ico';
      ico.innerHTML = icons.iconSvg('terminal');

      const card = document.createElement('div');
      card.className = 'cc-res-card';
      card.innerHTML = `
        <div class="cc-res-head">
          <strong>${entry.title}</strong>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="badge badge-${entry.status}">${entry.status}</span>
            <span class="cc-time">${entry.timestamp || ''}</span>
          </div>
        </div>
      `;

      if (entry.summaryLine) {
        const s = document.createElement('div');
        s.textContent = entry.summaryLine;
        card.appendChild(s);
      }

      if (entry.items) {
        entry.items.forEach((item) => {
          const client = state.clients.find((c) => c.id === item.client_id || c.hostname === item.client_hostname);
          const parsed = healthLib.parseStructuredResult(item, client);
          if (parsed && parsed.type === 'disk') {
            const p = parsed.primary;
            const cls = healthLib.metricColorClass(p.percent, 'disk', state.thresholds);
            const panel = document.createElement('div');
            panel.className = 'cc-disk-panel';
            panel.innerHTML = `
              ${buildDiskDonutSvg(p.percent)}
              <div class="cc-disk-meta">
                <div class="cc-disk-stats mono-text">${p.size} total &middot; ${p.used} used &middot; ${p.avail} free (${p.mount})</div>
                <div class="cc-disk-bar-row">
                  <div class="prog-track"><div class="prog-fill prog-${cls}" style="width:${p.percent}%"></div></div>
                  <strong class="mono-text">${p.percent}%</strong>
                </div>
              </div>
            `;
            card.appendChild(panel);
          } else if (parsed) {
            const structured = buildStructuredElement(item);
            if (structured) card.appendChild(structured);
          } else if (item.stdout || item.stderr) {
            const pre = document.createElement('pre');
            pre.className = 'raw-pre mono-text';
            pre.textContent = item.stdout || item.stderr;
            card.appendChild(pre);
          } else if (item.summary) {
            const d = document.createElement('div');
            d.textContent = item.summary;
            card.appendChild(d);
          }

          if (parsed && (item.stdout || item.stderr)) {
            const rawBtn = document.createElement('button');
            rawBtn.type = 'button';
            rawBtn.className = 'raw-toggle';
            rawBtn.textContent = '> View Raw Output';
            const pre = document.createElement('pre');
            pre.className = 'raw-pre mono-text hidden';
            pre.textContent = item.stdout || item.stderr;
            rawBtn.addEventListener('click', () => {
              const hidden = pre.classList.toggle('hidden');
              rawBtn.textContent = hidden ? '> View Raw Output' : '▾ Hide Raw Output';
            });
            card.append(rawBtn, pre);
          }
        });
      }

      if (entry.pendingId && !entry.resolved) {
        const editWrap = document.createElement('div');
        editWrap.className = 'cmd-edit-wrap';
        const editLbl = document.createElement('label');
        editLbl.className = 'cmd-edit-label';
        editLbl.textContent = 'Command to execute (editable):';
        const editInput = document.createElement('input');
        editInput.type = 'text';
        editInput.className = 'cmd-edit-input mono-text';
        editInput.value = entry.proposedCommand || '';
        editWrap.append(editLbl, editInput);
        card.appendChild(editWrap);

        const actions = document.createElement('div');
        actions.className = 'sys-banner-actions';
        const appBtn = document.createElement('button');
        appBtn.type = 'button';
        appBtn.className = 'btn-maroon btn-sm';
        appBtn.textContent = 'Approve & Execute';
        appBtn.addEventListener('click', () => handleApproval(entry, true, editInput.value.trim()));
        const canBtn = document.createElement('button');
        canBtn.type = 'button';
        canBtn.className = 'btn-outline btn-sm';
        canBtn.textContent = 'Cancel';
        canBtn.addEventListener('click', () => handleApproval(entry, false));
        actions.append(appBtn, canBtn);
        card.appendChild(actions);
      }

      row.append(ico, card);
      thread.appendChild(row);
    });

    if (state.isSubmitting) {
      const w = document.createElement('div');
      w.className = 'c-working';
      w.innerHTML = '<span class="spinner"></span><span>Working... translating command and executing on target(s).</span>';
      thread.appendChild(w);
    }

    thread.scrollTop = thread.scrollHeight;
  }

  function renderAll() {
    renderHeaderAndSidebar();
    renderKpis();
    renderTopology();
    renderConsoleTargets();
    renderConsoleThread();
    renderCommandCentre();
    renderRow4Performance();
    renderRow5Lists();
    renderMachinesTable();
    renderAlertsView();
    renderGroupsView();
    renderAuditView();
    renderUsersView();
  }

  async function syncAll() {
    try {
      const [clientsRaw, historyRaw, groupsRaw, alertsRaw, settingsRaw, usersRaw] = await Promise.all([
        api.getClients(),
        api.getHistory(),
        api.getGroups(),
        api.getAlerts(),
        api.getSettings(),
        api.getUsers().catch(() => [])
      ]);
      state.clients = clientsRaw.map(normalizeClient);
      state.history = historyRaw.map(normalizeHistory);
      state.groups = groupsRaw || [];
      state.alerts = alertsRaw || [];
      state.users = usersRaw || [];
      if (settingsRaw && settingsRaw.thresholds) {
        state.thresholds = settingsRaw.thresholds;
        $('th-cpu-warn').value = state.thresholds.cpu_warning;
        $('th-ram-warn').value = state.thresholds.ram_warning;
        $('th-disk-warn').value = state.thresholds.disk_warning;
        $('th-disk-crit').value = state.thresholds.disk_critical;
        $('th-hb-timeout').value = state.thresholds.heartbeat_timeout;
      }
      state.apiConnected = true;
      state.lastRefreshStr = new Date().toLocaleTimeString();

      if (!state.primarySelectedId && state.clients.length > 0) {
        const firstOn = state.clients.find((c) => c.status === 'online') || state.clients[0];
        state.primarySelectedId = firstOn.id;
        state.selectedIds.add(firstOn.id);
      }

      renderAll();
      fetchSelectedClientMetrics();
    } catch (err) {
      if (err && err.status === 401) {
        $('auth-overlay').classList.remove('hidden');
        return;
      }
      state.apiConnected = false;
      renderHeaderAndSidebar();
    }
  }

  function connectWs() {
    api.connectWebSocket({
      onStatusChange: (wsState) => {
        state.wsState = wsState;
        renderHeaderAndSidebar();
      },
      onEvent: (ev) => {
        if (!ev || !ev.type) return;
        if (ev.type === 'client_status' || ev.type === 'client_heartbeat') {
          const updated = normalizeClient(ev.client || ev);
          const idx = state.clients.findIndex((c) => c.id === updated.id);
          if (idx >= 0) state.clients[idx] = updated;
          else state.clients.push(updated);
          if (updated.status === 'online') {
            if (!state.metricsByClient[updated.id]) state.metricsByClient[updated.id] = [];
            state.metricsByClient[updated.id].push({
              timestamp: updated.lastSeen,
              cpu_percent: updated.cpuPercent,
              memory_percent: updated.memPercent,
              disk_percent: updated.diskPercent
            });
            if (state.metricsByClient[updated.id].length > 120) state.metricsByClient[updated.id].shift();
          }
          state.lastRefreshStr = new Date().toLocaleTimeString();
          renderAll();
        } else if (ev.type === 'history_appended' && ev.entry) {
          state.history.unshift(normalizeHistory(ev.entry));
          renderRow5Lists();
          renderAuditView();
        } else if (ev.type === 'alert_updated' && ev.alert) {
          const idx = state.alerts.findIndex((a) => a.id === ev.alert.id);
          if (idx >= 0) state.alerts[idx] = ev.alert;
          else state.alerts.unshift(ev.alert);
          if (ev.alert.status === 'active') {
            showToast(`${ev.alert.severity.toUpperCase()}: ${ev.alert.description}`);
          }
          renderAll();
        }
      }
    });
  }

  async function handleConsoleSubmit(e) {
    e.preventDefault();
    const targets = getConsoleTargets().filter((c) => c.status === 'online');
    const text = $('console-input').value.trim();
    if (!text || targets.length === 0 || state.isSubmitting) return;

    $('console-input').value = '';
    $('console-autocomplete').classList.add('hidden');
    state.commandHistory.unshift(text);
    state.commandHistoryIdx = -1;

    state.consoleEntries.push({ role: 'operator', text, timestamp: new Date().toLocaleTimeString() });
    state.isSubmitting = true;
    renderConsoleTargets();
    renderConsoleThread();
    renderCommandCentre();

    const startedAt = Date.now();
    try {
      const res = await api.submitRequest({
        clientIds: targets.map((t) => t.id),
        requestText: text
      });
      const dur = Date.now() - startedAt;

      if (res.requires_confirmation || res.status === 'pending_confirmation') {
        state.consoleEntries.push({
          role: 'result',
          title: `Approval Required (${targets.length} target)`,
          status: 'pending_confirmation',
          proposedCommand: res.generated_command || '',
          summaryLine: `Review or edit command before execution:`,
          pendingId: res.request_id,
          resolved: false,
          timestamp: new Date().toLocaleTimeString(),
          durationMs: dur
        });
      } else {
        const items = Array.isArray(res.results) ? res.results : [res];
        const okCount = items.filter((i) => i.status === 'success').length;
        state.consoleEntries.push({
          role: 'result',
          title: items.length > 1 ? `${okCount}/${items.length} machines responded` : items[0].client_hostname || 'Result',
          status: res.status || items[0].status || 'success',
          items,
          timestamp: new Date().toLocaleTimeString(),
          durationMs: dur
        });
        await syncAll();
      }
    } catch (err) {
      if (err && err.status === 401) $('auth-overlay').classList.remove('hidden');
      state.consoleEntries.push({
        role: 'result',
        title: 'Execution Error',
        status: 'failed',
        summaryLine: err.message || 'Request failed.',
        timestamp: new Date().toLocaleTimeString()
      });
    } finally {
      state.isSubmitting = false;
      renderConsoleTargets();
      renderConsoleThread();
      renderCommandCentre();
    }
  }

  async function handleApproval(entry, approved, editedCommand) {
    entry.resolved = true;
    state.isSubmitting = true;
    renderConsoleThread();
    renderCommandCentre();
    try {
      const res = approved
        ? await api.approveRequest(entry.pendingId, editedCommand)
        : await api.cancelRequest(entry.pendingId);
      const items = Array.isArray(res.results) ? res.results : [res];
      state.consoleEntries.push({
        role: 'result',
        title: approved ? 'Approved Execution' : 'Cancelled',
        status: res.status || 'success',
        items,
        timestamp: new Date().toLocaleTimeString()
      });
      await syncAll();
    } catch (err) {
      showToast(err.message || 'Approval failed.');
    } finally {
      state.isSubmitting = false;
      renderConsoleThread();
      renderCommandCentre();
    }
  }

  function initResizer() {
    const resizer = $('console-resizer');
    const panel = $('console-panel');
    let dragging = false;
    resizer.addEventListener('mousedown', () => { dragging = true; });
    global.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const rowRect = $('dash-split-row').getBoundingClientRect();
      const newWidth = Math.max(280, Math.min(640, rowRect.right - e.clientX));
      panel.style.width = `${newWidth}px`;
    });
    global.addEventListener('mouseup', () => { dragging = false; });
  }

  function bindEvents() {
    document.querySelectorAll('.nav-item[data-view]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
    document.querySelectorAll('[data-jump-view]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.jumpView)));

    $('sidebar-collapse-btn').addEventListener('click', () => {
      state.sidebarCollapsed = !state.sidebarCollapsed;
      localStorage.setItem('ongc_sidebar_collapsed', String(state.sidebarCollapsed));
      $('ico-collapse').innerHTML = icons.iconSvg(state.sidebarCollapsed ? 'chevron-right' : 'chevron-left');
      renderHeaderAndSidebar();
    });

    $('theme-toggle-btn').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));
    $('manual-refresh-btn').addEventListener('click', syncAll);
    $('notif-bell-btn').addEventListener('click', () => switchView('alerts'));
    $('banner-retry-btn').addEventListener('click', syncAll);
    $('banner-settings-btn').addEventListener('click', () => switchView('settings'));

    $('profile-trigger-btn').addEventListener('click', () => $('profile-dropdown').classList.toggle('hidden'));
    $('logout-btn').addEventListener('click', async () => {
      await api.logout().catch(() => {});
      api.disconnectWebSocket(true);
      $('auth-overlay').classList.remove('hidden');
    });

    $('global-search-input').addEventListener('input', (e) => {
      state.globalSearch = e.target.value;
      renderAll();
    });

    $('dash-group-filter').addEventListener('change', (e) => { state.groupFilter = e.target.value; renderAll(); });
    $('dash-status-filter').addEventListener('change', (e) => { state.statusFilter = e.target.value; renderAll(); });
    document.querySelectorAll('.tr-btn[data-window]').forEach((b) => {
      b.addEventListener('click', () => {
        state.timeWindowSec = Number(b.dataset.window);
        document.querySelectorAll('.tr-btn').forEach((x) => x.classList.toggle('is-active', x === b));
        fetchSelectedClientMetrics();
      });
    });

    document.querySelectorAll('.kpi-card[data-kpi-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.kpiFilter = state.kpiFilter === b.dataset.kpiFilter ? 'all' : b.dataset.kpiFilter;
        renderAll();
      });
    });

    document.querySelectorAll('.vtab[data-topo-mode]').forEach((b) => {
      b.addEventListener('click', () => {
        state.topoMode = b.dataset.topoMode;
        document.querySelectorAll('.vtab').forEach((x) => x.classList.toggle('is-active', x === b));
        $('topo-3d-wrap').classList.toggle('hidden', state.topoMode !== '3d');
        $('topo-2d-wrap').classList.toggle('hidden', state.topoMode !== '2d');
        $('topo-table-wrap').classList.toggle('hidden', state.topoMode !== 'table');
        renderTopology();
      });
    });

    $('topo-zoom-in').addEventListener('click', () => topo3d && topo3d.zoomBy(1.15));
    $('topo-zoom-out').addEventListener('click', () => topo3d && topo3d.zoomBy(0.85));
    $('topo-fit').addEventListener('click', () => topo3d && topo3d.fitToScreen());
    $('topo-reset').addEventListener('click', () => topo3d && topo3d.resetCamera());
    $('topo-cluster').addEventListener('click', (e) => {
      e.currentTarget.classList.toggle('is-active');
      renderTopology();
    });
    $('topo-fullscreen').addEventListener('click', () => {
      const card = $('topology-card');
      if (document.fullscreenElement) document.exitFullscreen();
      else card.requestFullscreen && card.requestFullscreen();
    });

    // Console controls
    $('console-clear-btn').addEventListener('click', () => { state.consoleEntries = []; renderConsoleThread(); renderCommandCentre(); });
    $('console-collapse-btn').addEventListener('click', () => $('console-panel').classList.toggle('is-collapsed'));
    $('console-expand-btn').addEventListener('click', () => switchView(state.activeView === 'console' ? 'dashboard' : 'console'));
    $('console-target-mode').addEventListener('change', (e) => { state.targetMode = e.target.value; renderConsoleTargets(); renderCommandCentre(); });

    // Command Centre events
    document.querySelectorAll('.cc-seg-tab[data-cc-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.ccTab = btn.dataset.ccTab;
        document.querySelectorAll('.cc-seg-tab').forEach((x) => x.classList.toggle('is-active', x === btn));
        renderCommandCentre();
      });
    });
    $('cc-target-search').addEventListener('input', (e) => { state.ccSearch = e.target.value; renderCommandCentre(); });
    $('cc-clear-btn').addEventListener('click', () => { state.consoleEntries = []; renderConsoleThread(); renderCommandCentre(); });
    const ccQuickBar = $('cc-quick-bar');
    QUICK_ACTIONS.slice(0, 7).forEach((qa) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qa-btn';
      btn.textContent = qa.label;
      btn.addEventListener('click', () => {
        $('console-input').value = qa.prompt;
        $('console-form').requestSubmit();
      });
      ccQuickBar.appendChild(btn);
    });
    $('cc-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = $('cc-input').value.trim();
      if (!val) return;
      $('cc-input').value = '';
      $('console-input').value = val;
      $('console-form').requestSubmit();
    });

    const qaGrid = $('console-quick-actions');
    QUICK_ACTIONS.forEach((qa) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qa-btn';
      btn.textContent = qa.label;
      btn.addEventListener('click', () => {
        $('console-input').value = qa.prompt;
        $('console-form').requestSubmit();
      });
      qaGrid.appendChild(btn);
    });

    $('console-form').addEventListener('submit', handleConsoleSubmit);
    $('console-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('console-form').requestSubmit();
      } else if (e.key === 'ArrowUp' && state.commandHistory.length > 0) {
        state.commandHistoryIdx = Math.min(state.commandHistory.length - 1, state.commandHistoryIdx + 1);
        $('console-input').value = state.commandHistory[state.commandHistoryIdx];
      } else if (e.key === 'ArrowDown') {
        state.commandHistoryIdx = Math.max(-1, state.commandHistoryIdx - 1);
        $('console-input').value = state.commandHistoryIdx >= 0 ? state.commandHistory[state.commandHistoryIdx] : '';
      }
    });

    $('console-input').addEventListener('input', (e) => {
      const val = e.target.value.trim().toLowerCase();
      const box = $('console-autocomplete');
      if (!val) { box.classList.add('hidden'); return; }
      const matches = AUTOCOMPLETE_SUGGESTIONS.filter((s) => s.toLowerCase().includes(val)).slice(0, 4);
      if (matches.length === 0) { box.classList.add('hidden'); return; }
      box.innerHTML = '';
      matches.forEach((m) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ac-item';
        b.textContent = m;
        b.addEventListener('click', () => {
          $('console-input').value = m;
          box.classList.add('hidden');
          $('console-input').focus();
        });
        box.appendChild(b);
      });
      box.classList.remove('hidden');
    });

    $('open-details-btn').addEventListener('click', () => state.primarySelectedId && openMachineDrawer(state.primarySelectedId));
    $('machine-display-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const clientId = state.drawerClientId;
      const saveButton = $('machine-display-save');
      saveButton.disabled = true;
      try {
        const updated = normalizeClient(await api.updateClientMeta(clientId, {
          display_name: $('machine-display-name').value.trim(),
          hidden_from_topology: $('machine-hide-topology').checked
        }));
        state.clients = state.clients.map((client) => client.id === clientId ? updated : client);
        renderAll();
        renderDrawerBody();
        showToast('Machine display settings saved.');
      } catch (error) {
        showToast(error.message || 'Could not save machine display settings.');
      } finally {
        saveButton.disabled = false;
      }
    });
    $('drawer-close-btn').addEventListener('click', () => $('machine-drawer').classList.add('hidden'));
    document.querySelectorAll('.dtab[data-dtab]').forEach((b) => {
      b.addEventListener('click', () => {
        state.drawerTab = b.dataset.dtab;
        document.querySelectorAll('.dtab').forEach((x) => x.classList.toggle('is-active', x === b));
        renderDrawerBody();
      });
    });

    $('machines-density').addEventListener('change', (e) => $('machines-table').classList.toggle('is-compact', e.target.value === 'compact'));
    $('machines-run-selected-btn').addEventListener('click', () => {
      state.selectedIds = new Set(state.machinesChecked);
      state.targetMode = 'selected';
      switchView('dashboard');
      renderConsoleTargets();
    });

    $('create-group-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api.createGroup({ name: $('new-group-name').value.trim(), category: $('new-group-cat').value });
      $('new-group-name').value = '';
      await syncAll();
      showToast('Machine group created.');
    });

    $('create-user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api.createUser({ username: $('new-user-name').value.trim(), password: $('new-user-pass').value, role: $('new-user-role').value });
      $('new-user-name').value = '';
      $('new-user-pass').value = '';
      await syncAll();
      showToast('User created.');
    });

    $('thresholds-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api.updateSettings({
        cpu_warning: Number($('th-cpu-warn').value),
        ram_warning: Number($('th-ram-warn').value),
        disk_warning: Number($('th-disk-warn').value),
        disk_critical: Number($('th-disk-crit').value),
        heartbeat_timeout: Number($('th-hb-timeout').value)
      });
      await syncAll();
      showToast('Alert thresholds saved.');
    });

    $('api-settings-form').addEventListener('submit', (e) => {
      e.preventDefault();
      api.updateConfig({ apiBaseUrl: $('cfg-api-url').value, wsUrl: $('cfg-ws-url').value });
      syncAll();
      connectWs();
      showToast('API settings updated.');
    });

    $('test-health-btn').addEventListener('click', async () => {
      const box = $('health-result-box');
      box.classList.remove('hidden');
      try {
        box.textContent = JSON.stringify(await api.checkHealth());
      } catch (err) {
        box.textContent = err.message;
      }
    });

    $('report-print-btn').addEventListener('click', () => global.print());
    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const me = await api.login($('login-username').value.trim(), $('login-password').value);
        state.currentUser = me;
        $('auth-overlay').classList.add('hidden');
        $('profile-menu-wrap').classList.remove('hidden');
        $('profile-username').textContent = me.username;
        $('profile-dd-user').textContent = me.username;
        $('profile-dd-role').textContent = me.role;
        $('profile-avatar').textContent = me.username[0].toUpperCase();
        $('sidebar-user-label').textContent = me.username;
        await syncAll();
        connectWs();
      } catch (err) {
        $('login-error').textContent = err.message || 'Sign in failed.';
        $('login-error').classList.remove('hidden');
      }
    });

    global.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        $('global-search-input').focus();
      }
    });
  }

  async function bootstrap() {
    hydrateIcons();
    applyTheme(state.theme);
    const cfg = api.getConfig();
    $('cfg-api-url').value = cfg.apiBaseUrl;
    $('cfg-ws-url').value = cfg.wsUrl;

    topo3d = new topoLib.NetworkTopology3D($('topo-3d-canvas'), $('topo-tooltip'), {
      onSelectClient: handleClientSelect,
      onOpenDetails: (c) => openMachineDrawer(c.id)
    });
    topo3d.setTheme(state.theme === 'dark');

    initResizer();
    bindEvents();

    try {
      const me = await api.getMe();
      state.currentUser = me;
      $('profile-menu-wrap').classList.remove('hidden');
      $('profile-username').textContent = me.username;
      $('profile-dd-user').textContent = me.username;
      $('profile-dd-role').textContent = me.role;
      $('profile-avatar').textContent = me.username[0].toUpperCase();
      $('sidebar-user-label').textContent = me.username;
      await syncAll();
      connectWs();
    } catch (err) {
      if (err && err.status === 401) {
        $('auth-overlay').classList.remove('hidden');
      } else {
        renderAll();
      }
    }
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})(window);
