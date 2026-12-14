/**
 * Interactive Netdata-style Time-Series & Sparkline Charts (100% local SVG).
 * Supports hover tooltips, current/avg/min/max statistics, and threshold lines.
 */
(function attachCharts(global) {
  'use strict';

  function computeStats(values) {
    if (!values || values.length === 0) {
      return { current: null, avg: null, min: null, max: null };
    }
    let sum = 0;
    let min = values[0];
    let max = values[0];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return {
      current: Math.round(values[values.length - 1] * 10) / 10,
      avg: Math.round((sum / values.length) * 10) / 10,
      min: Math.round(min * 10) / 10,
      max: Math.round(max * 10) / 10
    };
  }

  function renderSparkline(container, values, color) {
    while (container.firstChild) container.removeChild(container.firstChild);
    if (!values || values.length === 0) return;

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 120 28');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '28');
    svg.setAttribute('preserveAspectRatio', 'none');

    const w = 120;
    const h = 28;
    const pts = values.map((v, idx) => {
      const x = values.length === 1 ? w : (idx / (values.length - 1)) * w;
      const y = h - 3 - (Math.max(0, Math.min(100, v)) / 100) * (h - 6);
      return [x, y];
    });

    const lineD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${h} L${pts[0][0].toFixed(1)},${h} Z`;

    const area = document.createElementNS(ns, 'path');
    area.setAttribute('d', areaD);
    area.setAttribute('fill', color);
    area.setAttribute('fill-opacity', '0.16');

    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', lineD);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', '1.8');

    svg.append(area, line);
    container.appendChild(svg);
  }

  function renderTimeSeriesChart(container, { title, unit, samples, valueKey, color, warningThreshold, criticalThreshold }) {
    while (container.firstChild) container.removeChild(container.firstChild);

    const valid = (samples || []).filter((s) => typeof s[valueKey] === 'number');
    const values = valid.map((s) => s[valueKey]);
    const stats = computeStats(values);

    const card = document.createElement('div');
    card.className = 'ts-chart-card';

    const head = document.createElement('div');
    head.className = 'ts-chart-head';
    head.innerHTML = `
      <div>
        <div class="ts-chart-title">${title}</div>
        <div class="ts-chart-stats mono-text">
          Cur: <strong>${stats.current !== null ? stats.current + unit : '—'}</strong> ·
          Avg: ${stats.avg !== null ? stats.avg + unit : '—'} ·
          Min: ${stats.min !== null ? stats.min + unit : '—'} ·
          Max: ${stats.max !== null ? stats.max + unit : '—'}
        </div>
      </div>
    `;
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'ts-chart-body';

    if (valid.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ts-chart-empty';
      empty.textContent = 'No samples collected in this time window yet.';
      body.appendChild(empty);
      card.appendChild(body);
      container.appendChild(card);
      return;
    }

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 420 130');
    svg.setAttribute('class', 'ts-svg');

    const padL = 32;
    const padR = 10;
    const padT = 10;
    const padB = 22;
    const plotW = 420 - padL - padR;
    const plotH = 130 - padT - padB;

    // Horizontal grid lines (0, 50, 100)
    [0, 50, 100].forEach((tick) => {
      const y = padT + plotH - (tick / 100) * plotH;
      const gl = document.createElementNS(ns, 'line');
      gl.setAttribute('x1', String(padL));
      gl.setAttribute('x2', String(420 - padR));
      gl.setAttribute('y1', String(y));
      gl.setAttribute('y2', String(y));
      gl.setAttribute('stroke', 'var(--border)');
      gl.setAttribute('stroke-width', '1');
      svg.appendChild(gl);

      const lbl = document.createElementNS(ns, 'text');
      lbl.setAttribute('x', String(padL - 5));
      lbl.setAttribute('y', String(y + 3));
      lbl.setAttribute('text-anchor', 'end');
      lbl.setAttribute('font-size', '9');
      lbl.setAttribute('fill', 'var(--text-secondary)');
      lbl.textContent = `${tick}%`;
      svg.appendChild(lbl);
    });

    // Threshold lines
    const drawThreshold = (val, stroke) => {
      if (typeof val !== 'number') return;
      const y = padT + plotH - (Math.min(100, val) / 100) * plotH;
      const tl = document.createElementNS(ns, 'line');
      tl.setAttribute('x1', String(padL));
      tl.setAttribute('x2', String(420 - padR));
      tl.setAttribute('y1', String(y));
      tl.setAttribute('y2', String(y));
      tl.setAttribute('stroke', stroke);
      tl.setAttribute('stroke-width', '1');
      tl.setAttribute('stroke-dasharray', '4,4');
      svg.appendChild(tl);
    };
    drawThreshold(warningThreshold, '#F59E0B');
    drawThreshold(criticalThreshold, '#DC2626');

    const pts = valid.map((s, idx) => {
      const x = padL + (valid.length === 1 ? plotW : (idx / (valid.length - 1)) * plotW);
      const y = padT + plotH - (Math.max(0, Math.min(100, s[valueKey])) / 100) * plotH;
      return { x, y, sample: s };
    });

    const lineD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${padT + plotH} L${pts[0].x.toFixed(1)},${padT + plotH} Z`;

    const area = document.createElementNS(ns, 'path');
    area.setAttribute('d', areaD);
    area.setAttribute('fill', color);
    area.setAttribute('fill-opacity', '0.18');
    svg.appendChild(area);

    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', lineD);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', '2');
    svg.appendChild(line);

    // Interactive hover tooltip
    const tooltip = document.createElement('div');
    tooltip.className = 'ts-tooltip hidden mono-text';
    body.appendChild(tooltip);

    const hoverDot = document.createElementNS(ns, 'circle');
    hoverDot.setAttribute('r', '4');
    hoverDot.setAttribute('fill', color);
    hoverDot.setAttribute('stroke', '#FFFFFF');
    hoverDot.setAttribute('stroke-width', '1.5');
    hoverDot.style.display = 'none';
    svg.appendChild(hoverDot);

    svg.addEventListener('mousemove', (e) => {
      const rect = svg.getBoundingClientRect();
      const relX = ((e.clientX - rect.left) / rect.width) * 420;
      let nearest = pts[0];
      let bestDist = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const d = Math.abs(pts[i].x - relX);
        if (d < bestDist) {
          bestDist = d;
          nearest = pts[i];
        }
      }
      hoverDot.setAttribute('cx', String(nearest.x));
      hoverDot.setAttribute('cy', String(nearest.y));
      hoverDot.style.display = 'block';
      tooltip.classList.remove('hidden');
      tooltip.textContent = `${nearest.sample[valueKey]}${unit} · ${nearest.sample.timestamp}`;
      tooltip.style.left = `${Math.min(rect.width - 150, Math.max(8, e.clientX - rect.left + 8))}px`;
      tooltip.style.top = '6px';
    });

    svg.addEventListener('mouseleave', () => {
      hoverDot.style.display = 'none';
      tooltip.classList.add('hidden');
    });

    body.appendChild(svg);
    card.appendChild(body);
    container.appendChild(card);
  }

  global.RAS_CHARTS = {
    computeStats,
    renderSparkline,
    renderTimeSeriesChart
  };
})(window);
