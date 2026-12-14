/**
 * Unified health evaluation & structured command output parsers.
 * Ensures KPI cards, topology nodes, machine tables, and alerts use
 * identical threshold logic across the entire dashboard.
 */
(function attachHealthAndParsers(global) {
  'use strict';

  const DEFAULT_THRESHOLDS = {
    cpu_warning: 90,
    ram_warning: 85,
    disk_warning: 80,
    disk_critical: 95,
    heartbeat_timeout: 60
  };

  function evaluateClientHealth(client, thresholds) {
    const t = Object.assign({}, DEFAULT_THRESHOLDS, thresholds || {});
    if (!client || client.status !== 'online') {
      return {
        connectivity: 'offline',
        health: 'offline',
        reasons: ['Agent offline']
      };
    }

    const reasons = [];
    let health = 'healthy';

    if (typeof client.diskPercent === 'number') {
      if (client.diskPercent >= t.disk_critical) {
        health = 'critical';
        reasons.push(`Disk critical (${client.diskPercent}%)`);
      } else if (client.diskPercent >= t.disk_warning) {
        health = 'warning';
        reasons.push(`Disk high (${client.diskPercent}%)`);
      }
    }

    if (typeof client.memPercent === 'number' && client.memPercent >= t.ram_warning) {
      if (health !== 'critical') {
        health = 'warning';
      }
      reasons.push(`Memory high (${client.memPercent}%)`);
    }

    if (typeof client.cpuPercent === 'number' && client.cpuPercent >= t.cpu_warning) {
      if (health !== 'critical') {
        health = 'warning';
      }
      reasons.push(`CPU high (${client.cpuPercent}%)`);
    }

    return {
      connectivity: 'online',
      health,
      reasons
    };
  }

  function metricColorClass(percent, kind, thresholds) {
    if (typeof percent !== 'number') {
      return 'neutral';
    }
    const t = Object.assign({}, DEFAULT_THRESHOLDS, thresholds || {});
    if (kind === 'disk') {
      if (percent >= t.disk_critical) return 'critical';
      if (percent >= t.disk_warning) return 'warning';
      return 'healthy';
    }
    if (kind === 'ram') {
      return percent >= t.ram_warning ? 'warning' : 'healthy';
    }
    if (kind === 'cpu') {
      return percent >= t.cpu_warning ? 'warning' : 'healthy';
    }
    return 'healthy';
  }

  function parseDfOutput(stdout) {
    if (!stdout) return null;
    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length < 2 || !/Filesystem/i.test(lines[0])) {
      return null;
    }

    const volumes = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      // Match percentage token like 72%
      const parts = line.split(/\s+/);
      const pctIdx = parts.findIndex((p) => /^\d+%$/.test(p));
      if (pctIdx < 3) continue;
      const pct = parseInt(parts[pctIdx].replace('%', ''), 10);
      const mount = parts.slice(pctIdx + 1).join(' ') || '/';
      const filesystem = parts.slice(0, pctIdx - 3).join(' ') || parts[0];
      const size = parts[pctIdx - 3];
      const used = parts[pctIdx - 2];
      const avail = parts[pctIdx - 1];
      // Filter noisy pseudo-filesystems on macOS/Linux unless root
      if (mount.startsWith('/System/Volumes') && mount !== '/System/Volumes/Data') {
        continue;
      }
      volumes.push({ filesystem, size, used, avail, percent: pct, mount });
    }
    if (volumes.length === 0) return null;

    // Pick primary volume (/ or /System/Volumes/Data or highest usage)
    const primary =
      volumes.find((v) => v.mount === '/') ||
      volumes.find((v) => v.mount === '/System/Volumes/Data') ||
      volumes[0];

    return {
      type: 'disk',
      primary,
      volumes
    };
  }

  function parseOsOutput(stdout, fallbackClient) {
    if (!stdout) return null;
    const text = stdout.trim();
    const isSwVers = /ProductName:\s*(.+)/i.test(text);
    const isRedhat = /Red Hat Enterprise Linux/i.test(text);

    if (!isSwVers && !isRedhat && !/Darwin|Linux|Microsoft Windows/i.test(text)) {
      return null;
    }

    let osName = (fallbackClient && fallbackClient.osVersion) || 'Unknown OS';
    let version = '';
    let kernel = (fallbackClient && fallbackClient.kernel) || '';
    let arch = '';
    let hostname = (fallbackClient && fallbackClient.hostname) || '';

    if (isSwVers) {
      const nameMatch = text.match(/ProductName:\s*(.+)/i);
      const verMatch = text.match(/ProductVersion:\s*(.+)/i);
      const buildMatch = text.match(/BuildVersion:\s*(.+)/i);
      osName = nameMatch ? nameMatch[1].trim() : 'macOS';
      version = verMatch ? verMatch[1].trim() : '';
      if (buildMatch) version += ` (${buildMatch[1].trim()})`;
    } else if (isRedhat) {
      const firstLine = text.split(/\r?\n/)[0].trim();
      osName = firstLine;
      const vMatch = firstLine.match(/(\d+\.\d+)/);
      if (vMatch) version = vMatch[1];
    }

    const unameLine = text.split(/\r?\n/).find((l) => /Darwin|Linux/.test(l) && !/ProductName/.test(l));
    if (unameLine) {
      const parts = unameLine.trim().split(/\s+/);
      if (parts.length >= 3) {
        hostname = hostname || parts[1];
        kernel = parts[2];
        arch = parts[parts.length - 1];
      }
    }

    return {
      type: 'os',
      osName,
      version: version || osName,
      kernel: kernel || '—',
      arch: arch || '—',
      hostname: hostname || '—'
    };
  }

  function parseMemoryOutput(stdout) {
    if (!stdout) return null;
    const text = stdout.trim();
    // Linux `free -h`
    const memLine = text.split(/\r?\n/).find((l) => /^Mem:/i.test(l.trim()));
    if (memLine) {
      const parts = memLine.trim().split(/\s+/);
      if (parts.length >= 4) {
        return {
          type: 'memory',
          total: parts[1],
          used: parts[2],
          free: parts[3],
          available: parts[6] || parts[3]
        };
      }
    }
    // macOS `vm_stat`
    if (/Mach Virtual Memory Statistics/i.test(text)) {
      const pageMatch = text.match(/page size of (\d+) bytes/i);
      const pageSize = pageMatch ? parseInt(pageMatch[1], 10) : 16384;
      const getPages = (label) => {
        const m = text.match(new RegExp(`${label}:\\s+(\\d+)`, 'i'));
        return m ? parseInt(m[1], 10) : 0;
      };
      const active = getPages('Pages active') + getPages('Pages wired down');
      const free = getPages('Pages free') + getPages('Pages inactive') + getPages('Pages speculative');
      const totalBytes = (active + free) * pageSize;
      const usedBytes = active * pageSize;
      if (totalBytes > 0) {
        const toGb = (b) => `${(b / (1024 ** 3)).toFixed(1)} GiB`;
        return {
          type: 'memory',
          total: toGb(totalBytes),
          used: toGb(usedBytes),
          free: toGb(totalBytes - usedBytes),
          percent: Math.round((usedBytes / totalBytes) * 1000) / 10
        };
      }
    }
    return null;
  }

  function parseStructuredResult(item, client) {
    const cmd = String(item.generated_command || item.command || '').toLowerCase();
    const out = item.stdout || '';
    if (!out || item.status !== 'success') {
      return null;
    }
    if (cmd.includes('df ') || cmd === 'df') {
      return parseDfOutput(out);
    }
    if (cmd.includes('sw_vers') || cmd.includes('redhat-release') || cmd.includes('uname')) {
      return parseOsOutput(out, client);
    }
    if (cmd.includes('free') || cmd.includes('vm_stat')) {
      return parseMemoryOutput(out);
    }
    return null;
  }

  global.RAS_HEALTH = {
    DEFAULT_THRESHOLDS,
    evaluateClientHealth,
    metricColorClass,
    parseStructuredResult
  };
})(window);
