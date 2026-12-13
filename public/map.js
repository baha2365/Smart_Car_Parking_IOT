(() => {
  'use strict';
 
  const POLL_MS = 5000; // how often the marker refreshes its free/total numbers
  const P = window.PARKING_CONFIG;
 
  if (typeof window.L === 'undefined') {
    // Leaflet did not load (usually: no internet). Offer the parking page instead.
    document.getElementById('map').hidden = true;
    document.getElementById('mapError').hidden = false;
    return;
  }
 
  // ---------------------------------------------------------------- map
  const map = L.map('map').setView(P.mapCenter, P.mapZoom);
 
  // OpenStreetMap tiles. Their rules ask for this attribution to stay visible.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
 
  // ---------------------------------------------------------------- marker
  // A small "P" badge that shows the number of free spaces and turns
  // green (free spaces), red (full) or grey (no live data).
  function markerIcon(state, text) {
    return L.divIcon({
      className: 'pin-wrap',
      html: `<div class="pin" data-state="${state}"><span class="pin-p">P</span><span class="pin-n">${text}</span></div>`,
      iconSize: [68, 44],
      iconAnchor: [34, 44], // the tip of the badge points at the parking
      popupAnchor: [0, -42],
    });
  }
 
  const marker = L.marker([P.lat, P.lng], {
    icon: markerIcon('unknown', '…'),
    title: P.name,
    riseOnHover: true,
  }).addTo(map);
 
  // ---------------------------------------------------------------- popup
  const popup = document.createElement('div');
  popup.className = 'pop';
  popup.innerHTML = `
    <div class="pop-name"></div>
    <div class="pop-addr"></div>
    <div class="pop-status" data-state="unknown">Checking…</div>
    <a class="open-btn" href="parking.html">Open parking</a>`;
  popup.querySelector('.pop-name').textContent = P.name;
  popup.querySelector('.pop-addr').textContent = P.address;
  const statusEl = popup.querySelector('.pop-status');
 
  marker.bindPopup(popup, { minWidth: 220, closeButton: true });
  marker.openPopup(); // show it right away so the user sees where to click
 
  // ---------------------------------------------------------------- live numbers
  function show(state, badge, line) {
    marker.setIcon(markerIcon(state, badge));
    statusEl.dataset.state = state;
    statusEl.textContent = line;
  }
 
  async function refresh() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const s = await res.json();
 
      if (s.status === 'live') {
        const { free, total } = s.summary;
        if (free > 0) show('free', `${free}/${total}`, `${free} of ${total} spaces free`);
        else show('occupied', `0/${total}`, `Full: 0 of ${total} spaces free`);
      } else if (s.status === 'stale') {
        show('unknown', '?', 'No live data: the camera stopped sending pictures');
      } else if (s.status === 'waiting') {
        show('unknown', '…', 'Waiting for the first camera picture');
      } else {
        show('unknown', '–', 'Parking spaces are not set up yet');
      }
    } catch (e) {
      console.warn(e);
      show('unknown', '!', 'Cannot reach the parking server');
    }
  }
 
  refresh();
  setInterval(refresh, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
})();
 