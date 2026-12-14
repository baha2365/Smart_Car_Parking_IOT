(() => {
  'use strict';

  const POLL_MS = 5000; // how often the markers refresh their free/total numbers
  const ALMATY = [43.2383, 76.9453]; // where the map opens
  const START_ZOOM = 14;

  if (typeof window.L === 'undefined') {
    // Leaflet did not load (usually: no internet). Offer the parking page instead.
    document.getElementById('map').hidden = true;
    document.getElementById('mapError').hidden = false;
    return;
  }

  // ---------------------------------------------------------------- map
  const map = L.map('map').setView(ALMATY, START_ZOOM);

  // OpenStreetMap tiles. Their rules ask for this attribution to stay visible.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  const dbNote = document.getElementById('dbNote');

  // ---------------------------------------------------------------- markers
  // A small "P" badge that shows the number of free lots and turns
  // green (free lots), red (full) or grey (no live data).
  function markerIcon(state, text) {
    return L.divIcon({
      className: 'pin-wrap',
      html: `<div class="pin" data-state="${state}"><span class="pin-p">P</span><span class="pin-n">${text}</span></div>`,
      iconSize: [68, 44],
      iconAnchor: [34, 44], // the tip of the badge points at the parking
      popupAnchor: [0, -42],
    });
  }

  const markers = new Map(); // parking id -> { marker, popup elements }
  let firstLoad = true;

  function makeMarker(p) {
    const marker = L.marker([p.latitude, p.longitude], {
      icon: markerIcon('unknown', '…'),
      title: p.name,
      riseOnHover: true,
    }).addTo(map);

    const box = document.createElement('div');
    box.className = 'pop';
    box.innerHTML = `
      <div class="pop-name"></div>
      <div class="pop-addr"></div>
      <div class="pop-info"></div>
      <div class="pop-status" data-state="unknown">Checking…</div>
      <a class="open-btn" href="parking.html?id=${p.id}">Open parking</a>`;
    marker.bindPopup(box, { minWidth: 220 });

    const m = {
      marker,
      name: box.querySelector('.pop-name'),
      addr: box.querySelector('.pop-addr'),
      info: box.querySelector('.pop-info'),
      status: box.querySelector('.pop-status'),
      button: box.querySelector('.open-btn'),
    };
    markers.set(p.id, m);
    return m;
  }

  function priceText(p) {
    const parts = [];
    if (p.pricePerHourKzt != null) parts.push(p.pricePerHourKzt === 0 ? 'Free' : `${p.pricePerHourKzt} ₸ per hour`);
    if (p.openingHours) parts.push(p.openingHours);
    if (p.totalLots) parts.push(`${p.totalLots} lots`);
    return parts.join(' · ');
  }

  function liveText(p) {
    const l = p.live;
    if (!p.hasCamera || !l) return ['unknown', '–', 'No camera: live data not available'];
    if (l.status === 'live') {
      if (l.free > 0) return ['free', `${l.free}/${l.total}`, `${l.free} of ${l.total} lots free`];
      return ['occupied', `0/${l.total}`, `Full: 0 of ${l.total} lots free`];
    }
    if (l.status === 'stale') return ['unknown', '?', 'No live data: the camera stopped sending pictures'];
    if (l.status === 'waiting') return ['unknown', '…', 'Waiting for the first camera picture'];
    return ['unknown', '–', 'Parking lots are not set up yet'];
  }

  function update(p) {
    const m = markers.get(p.id) || makeMarker(p);
    m.marker.setLatLng([p.latitude, p.longitude]);
    m.name.textContent = p.name;
    m.addr.textContent = p.address;
    m.info.textContent = priceText(p);
    m.info.hidden = !m.info.textContent;
    m.button.hidden = !p.hasCamera;
    const [state, badge, line] = liveText(p);
    m.marker.setIcon(markerIcon(state, badge));
    m.status.dataset.state = state;
    m.status.textContent = line;
  }

  // ---------------------------------------------------------------- loading from the server
  async function refresh() {
    try {
      const res = await fetch('/api/parkings', { cache: 'no-store' });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = await res.json();

      const seen = new Set();
      for (const p of data.parkings) {
        update(p);
        seen.add(p.id);
      }
      for (const [id, m] of markers) {
        if (!seen.has(id)) {
          m.marker.remove();
          markers.delete(id);
        }
      }
      dbNote.hidden = data.database;

      if (firstLoad && data.parkings.length) {
        firstLoad = false;
        // show the first parking's popup right away so the user sees where to click
        markers.get(data.parkings[0].id).marker.openPopup();
      }
    } catch (e) {
      console.warn(e);
      for (const m of markers.values()) {
        m.marker.setIcon(markerIcon('unknown', '!'));
        m.status.dataset.state = 'unknown';
        m.status.textContent = 'Cannot reach the parking server';
      }
    }
  }

  refresh();
  setInterval(refresh, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
})();
