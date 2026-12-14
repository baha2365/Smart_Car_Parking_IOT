(() => {
  'use strict';

  const POLL_MS = 3000; // the camera sends a picture every ~10 s; polling a bit faster keeps the page snappy
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const $ = (id) => document.getElementById(id);
  const els = {
    svg: $('lot'),
    empty: $('empty'),
    notice: $('notice'),
    updated: $('updated'),
    free: $('freeCount'),
    occ: $('occCount'),
    unknownKey: $('unknownKey'),
  };

  // name and address of this parking, from the database (parking.html?id=1)
  const parkingId = Number(new URLSearchParams(location.search).get('id')) || 1;
  fetch('/api/parkings', { cache: 'no-store' })
    .then((r) => r.json())
    .then((data) => {
      const p = data.parkings.find((x) => x.id === parkingId);
      if (!p) return;
      $('placeName').textContent = `${p.name} · ${p.address}`;
      document.title = `${p.name} · Smart Parking`;
    })
    .catch((e) => console.warn(e));

  let layoutVersion = null;
  let cells = []; // [{ id, poly, marks }]
  let fetchedAt = 0; // when the last good status arrived (ms)
  let ageAtFetch = null; // server-reported age of the data at that moment (s)
  let currentStatus = 'connecting';

  // ---------------------------------------------------------------- helpers
  async function getJSON(url) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      const err = new Error(`${url} -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  function svgEl(name, attrs = {}) {
    const el = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }

  const fmt = (n) => (Math.round(n * 10) / 10).toString();

  function agoText(seconds) {
    if (seconds < 3) return 'just now';
    if (seconds < 60) return `${Math.round(seconds)} s ago`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    return 'over an hour ago';
  }

  // ---------------------------------------------------------------- drawing the lot
  // Each cell keeps the position and rough shape of the slot you drew on the camera
  // picture. It is shrunk slightly and given a rounded outline so that cells look like
  // the rounded seats of the cinema picture, with a small gap between neighbours.
  function shrinkForCell(points) {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const w = Math.max(maxX - minX, 1);
    const h = Math.max(maxY - minY, 1);
    const m = Math.min(w, h);
    const inset = 0.21 * m;
    const sx = Math.max((w - 2 * inset) / w, 0.25);
    const sy = Math.max((h - 2 * inset) / h, 0.25);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    return {
      points: points.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]),
      stroke: 0.3 * m, // thick round-joined outline = rounded corners
      cx, cy, m,
    };
  }

  function centroidOf(points) {
    // area-weighted centroid; falls back to the average for degenerate shapes
    let a = 0, cx = 0, cy = 0;
    for (let i = 0; i < points.length; i++) {
      const [x0, y0] = points[i];
      const [x1, y1] = points[(i + 1) % points.length];
      const f = x0 * y1 - x1 * y0;
      a += f; cx += (x0 + x1) * f; cy += (y0 + y1) * f;
    }
    if (Math.abs(a) < 1e-6) {
      return [points.reduce((s, p) => s + p[0], 0) / points.length, points.reduce((s, p) => s + p[1], 0) / points.length];
    }
    return [cx / (3 * a), cy / (3 * a)];
  }

  function buildLot(layout) {
    const svg = els.svg;
    svg.replaceChildren();
    cells = [];

    const shapes = layout.slots.map((s) => ({ id: s.id, raw: s.points, ...shrinkForCell(s.points) }));

    // view box = bounding box of all cells (so empty parts of the camera picture take no space)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of shapes) {
      const pad = s.stroke / 2;
      for (const [x, y] of s.points) {
        minX = Math.min(minX, x - pad); maxX = Math.max(maxX, x + pad);
        minY = Math.min(minY, y - pad); maxY = Math.max(maxY, y + pad);
      }
    }
    const margin = 0.04 * Math.max(maxX - minX, maxY - minY);
    minX -= margin; minY -= margin; maxX += margin; maxY += margin;
    svg.setAttribute('viewBox', `${fmt(minX)} ${fmt(minY)} ${fmt(maxX - minX)} ${fmt(maxY - minY)}`);

    // soft glow so lit cells look lit
    const medianM = shapes.map((s) => s.m).sort((a, b) => a - b)[Math.floor(shapes.length / 2)];
    const defs = svgEl('defs');
    const filter = svgEl('filter', { id: 'glow', x: '-30%', y: '-30%', width: '160%', height: '160%' });
    filter.append(
      svgEl('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: fmt(0.12 * medianM), result: 'blur' }),
      svgEl('feColorMatrix', {
        in: 'blur', type: 'matrix', result: 'soft',
        values: '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.55 0',
      }),
    );
    const merge = svgEl('feMerge');
    merge.append(svgEl('feMergeNode', { in: 'soft' }), svgEl('feMergeNode', { in: 'SourceGraphic' }));
    filter.append(merge);
    defs.append(filter);
    svg.append(defs);

    const cellGroup = svgEl('g', { filter: 'url(#glow)' });
    const markGroup = svgEl('g');
    svg.append(cellGroup, markGroup);

    for (const s of shapes) {
      const poly = svgEl('polygon', {
        class: 'cell',
        points: s.points.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(' '),
        'stroke-width': fmt(s.stroke),
        'stroke-linejoin': 'round',
        'data-state': 'unknown',
      });
      const title = svgEl('title');
      title.textContent = `Space ${s.id}`;
      poly.append(title);
      cellGroup.append(poly);

      // marks: the space number (shown when free) and a car icon (shown when occupied),
      // so the state is readable without relying on red/green alone
      const [cx, cy] = centroidOf(s.raw);
      const marks = svgEl('g', { class: 'slot-marks', 'data-state': 'unknown' });

      const num = svgEl('text', {
        class: 'mark mark-num', x: fmt(cx), y: fmt(cy), 'font-size': fmt(0.42 * s.m),
      });
      num.textContent = String(s.id);

      const size = 0.5 * s.m;
      const car = svgEl('g', {
        class: 'mark mark-car',
        transform: `translate(${fmt(cx - size / 2)} ${fmt(cy - size / 2)}) scale(${(size / 24).toFixed(4)})`,
      });
      car.append(
        svgEl('path', {
          class: 'body',
          d: 'M3.5 14.5 L5.3 9.2 Q5.8 7.8 7.3 7.8 H16.7 Q18.2 7.8 18.7 9.2 L20.5 14.5 V18 Q20.5 18.8 19.7 18.8 H18.3 Q17.5 18.8 17.5 18 V17 H6.5 V18 Q6.5 18.8 5.7 18.8 H4.3 Q3.5 18.8 3.5 18 Z',
        }),
        svgEl('path', { class: 'cut', d: 'M7.7 9.6 H16.3 L17.2 12.2 H6.8 Z' }),
        svgEl('circle', { class: 'cut', cx: '6.9', cy: '14.6', r: '1.3' }),
        svgEl('circle', { class: 'cut', cx: '17.1', cy: '14.6', r: '1.3' }),
      );

      marks.append(num, car);
      markGroup.append(marks);
      cells.push({ id: s.id, poly, marks, title });
    }
  }

  function paint(stateFor) {
    for (const c of cells) {
      const st = stateFor(c.id);
      c.poly.dataset.state = st;
      c.marks.dataset.state = st;
      c.title.textContent =
        st === 'free' ? `Space ${c.id}: free` : st === 'occupied' ? `Space ${c.id}: occupied` : `Space ${c.id}: no live data`;
    }
  }

  // ---------------------------------------------------------------- UI state
  function showNotice(text) {
    els.notice.hidden = !text;
    els.notice.textContent = text || '';
  }

  function showEmpty(html) {
    els.empty.innerHTML = html;
    els.empty.hidden = !html;
    els.svg.toggleAttribute('hidden', !!html); // SVG elements have no .hidden property
  }

  function setCounts(free, occ) {
    els.free.textContent = free ?? '–';
    els.occ.textContent = occ ?? '–';
  }

  function renderUpdatedLine() {
    if (currentStatus === 'live' || currentStatus === 'stale') {
      const age = (ageAtFetch ?? 0) + (Date.now() - fetchedAt) / 1000;
      els.updated.textContent = `Updated ${agoText(age)}`;
    }
  }

  async function ensureLayout(version) {
    if (version === layoutVersion && cells.length) return;
    const layout = await getJSON('/api/layout');
    buildLot(layout);
    layoutVersion = layout.version;
    showEmpty('');
  }

  function applyStatus(s) {
    currentStatus = s.status;
    fetchedAt = Date.now();
    ageAtFetch = s.ageSeconds;

    els.unknownKey.hidden = s.status === 'live';

    if (s.status === 'live') {
      const occupied = new Set(s.occupiedIds);
      paint((id) => (occupied.has(id) ? 'occupied' : 'free'));
      setCounts(s.summary.free, s.summary.occupied);
      showNotice('');
      renderUpdatedLine();
    } else if (s.status === 'stale') {
      paint(() => 'unknown');
      setCounts(null, null);
      showNotice('The camera has stopped sending pictures, so the spaces below may not be accurate.');
      renderUpdatedLine();
    } else {
      // waiting: layout exists but no picture has been analysed yet
      paint(() => 'unknown');
      setCounts(null, null);
      showNotice('Waiting for the first picture from the camera…');
      els.updated.textContent = 'Starting up';
    }
  }

  function showOffline() {
    currentStatus = 'offline';
    paint(() => 'unknown');
    setCounts(null, null);
    els.unknownKey.hidden = false;
    showNotice('Cannot reach the parking server. Retrying…');
    els.updated.textContent = 'Offline';
  }

  // ---------------------------------------------------------------- polling
  let timer = null;

  async function tick() {
    clearTimeout(timer);
    try {
      const s = await getJSON('/api/status');
      if (s.status === 'no-layout') {
        currentStatus = 'no-layout';
        layoutVersion = null;
        cells = [];
        setCounts(null, null);
        showNotice('');
        els.unknownKey.hidden = true;
        els.updated.textContent = 'Not set up yet';
        showEmpty(
          '<strong>No parking spaces defined yet</strong>' +
          'Draw them on a camera picture with <code>python vision/draw_slots.py --esp http://CAMERA_IP/capture</code>'
        );
      } else {
        await ensureLayout(s.layoutVersion);
        applyStatus(s);
      }
    } catch (e) {
      console.warn(e);
      if (cells.length) showOffline();
      else {
        els.updated.textContent = 'Offline';
        showNotice('Cannot reach the parking server. Retrying…');
      }
    }
    timer = setTimeout(tick, POLL_MS);
  }

  setInterval(renderUpdatedLine, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick();
  });
  tick();
})();
