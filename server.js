'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Settings from the .env file next to this script (database password etc.), if there is one.
// (process.loadEnvFile needs Node.js 20.12 or newer.)
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === 'function') process.loadEnvFile(ENV_FILE);

const { VisionWorker } = require('./vision-worker');
const db = require('./db');

// ------------------------------------------------------------------ config
const PORT = Number(process.env.PORT) || 3000;
const UPLOAD_TOKEN = process.env.UPLOAD_TOKEN || ''; // optional shared secret with the ESP32-CAM
const STALE_AFTER_SECONDS = Number(process.env.STALE_AFTER_SECONDS) || 35; // ~3 missed pictures
const SLOTS_FILE = path.resolve(process.env.SLOTS_FILE || path.join(__dirname, 'parking_slots.json'));
const FRAMES_DIR = path.join(__dirname, 'frames');
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

// ------------------------------------------------------------------ frames dir
// Start clean: nothing from a previous run is left on disk.
fs.mkdirSync(FRAMES_DIR, { recursive: true });
for (const f of fs.readdirSync(FRAMES_DIR)) {
  if (f.startsWith('frame-')) fs.rmSync(path.join(FRAMES_DIR, f), { force: true });
}

// ------------------------------------------------------------------ layout (the slots you drew)
let layoutCache = { mtimeMs: -1, value: null };

function loadLayout() {
  let st;
  try {
    st = fs.statSync(SLOTS_FILE);
  } catch {
    layoutCache = { mtimeMs: -1, value: null };
    return null;
  }
  if (st.mtimeMs === layoutCache.mtimeMs) return layoutCache.value;

  let value = null;
  try {
    const raw = fs.readFileSync(SLOTS_FILE);
    const data = JSON.parse(raw.toString('utf8'));
    // New format: {"width","height","slots":[[[x,y],...],...]}; old format: [[[x,y],...],...]
    const list = Array.isArray(data) ? data : data.slots;
    const slots = list.map((pts, i) => ({
      id: i + 1,
      points: pts.map((p) => [Number(p[0]), Number(p[1])]),
    }));
    const ok =
      slots.length > 0 && slots.every((s) => s.points.length >= 3 && s.points.every((p) => p.every(Number.isFinite)));
    if (ok) {
      value = {
        version: crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12),
        width: Array.isArray(data) ? null : Number(data.width) || null,
        height: Array.isArray(data) ? null : Number(data.height) || null,
        slots,
      };
    } else {
      console.warn(`[layout] ${SLOTS_FILE} has no valid slots`);
    }
  } catch (e) {
    console.warn(`[layout] cannot read ${SLOTS_FILE}: ${e.message}`);
  }
  layoutCache = { mtimeMs: st.mtimeMs, value };
  if (value) db.syncLayout(value).catch(() => {}); // copy the lots into the database
  return value;
}

// ------------------------------------------------------------------ state
const state = {
  lastFrameAt: null, // when the last picture arrived from the camera
  detectedAt: null, // when the last analysis finished
  layoutVersion: null, // which slot layout that analysis used
  occupied: new Set(), // ids of occupied slots
  cars: 0,
  workerReady: false,
  lastError: null,
};

// ------------------------------------------------------------------ vision worker
const worker = new VisionWorker({
  python: PYTHON,
  script: path.join(__dirname, 'vision', 'detector.py'),
  cwd: path.join(__dirname, 'vision'),
  env: { SLOTS_FILE },
});

const ts = () => new Date().toLocaleTimeString('en-GB');

worker.on('log', (line) => console.log(`[vision] ${line}`));
worker.on('ready', () => {
  state.workerReady = true;
  state.lastError = null;
  console.log(`[${ts()}] Vision worker ready (YOLO model loaded)`);
});
worker.on('down', (why, retryMs) => {
  state.workerReady = false;
  state.lastError = why;
  console.error(`[${ts()}] ${why}. Restarting in ${retryMs / 1000}s`);
});
worker.on('failure', (message) => {
  state.lastError = message;
  console.error(`[${ts()}] Detection failed: ${message}`);
});
worker.on('result', (r) => {
  state.occupied = new Set(r.slots.filter((s) => s.occupied).map((s) => s.id));
  state.layoutVersion = r.layoutVersion;
  state.cars = r.cars;
  state.detectedAt = Date.now();
  state.lastError = null;
  const free = r.slots.length - state.occupied.size;
  const layout = loadLayout();
  if (layout && layout.version === r.layoutVersion) {
    db.recordResult({ total: r.slots.length, occupiedIds: state.occupied, cars: r.cars }).catch(() => {});
  }
  console.log(
    `[${ts()}] ${free} free / ${state.occupied.size} occupied (${r.cars} vehicles seen, ${r.totalMs} ms)`
  );
});
worker.start();

// ------------------------------------------------------------------ app
const app = express();
app.disable('x-powered-by');

function checkToken(req, res, next) {
  if (UPLOAD_TOKEN && req.get('X-Upload-Token') !== UPLOAD_TOKEN) {
    return res.status(401).json({ ok: false, error: 'bad token' });
  }
  next();
}

let frameSeq = 0;
// The newest camera picture, kept in memory only (never on disk), so draw_slots.py can
// draw the slots on exactly what the ESP32-CAM sees:  GET /api/latest.jpg
let latestFrame = null; // { buf, at, from }

// The ESP32-CAM POSTs the raw JPEG here every ~10 seconds.
app.post(
  '/upload',
  checkToken,
  express.raw({ type: () => true, limit: MAX_FRAME_BYTES }),
  (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length < 1000 || buf[0] !== 0xff || buf[1] !== 0xd8) {
      return res.status(400).json({ ok: false, error: 'body must be a JPEG image' });
    }
    const file = path.join(FRAMES_DIR, `frame-${Date.now()}-${++frameSeq}.jpg`);
    try {
      fs.writeFileSync(file + '.part', buf);
      fs.renameSync(file + '.part', file); // atomic: the worker never sees a half-written file
    } catch (e) {
      console.error(`[${ts()}] cannot save frame: ${e.message}`);
      return res.status(500).json({ ok: false, error: 'cannot save frame' });
    }
    state.lastFrameAt = Date.now();
    latestFrame = { buf, at: state.lastFrameAt, from: req.ip };
    console.log(`[${ts()}] picture received (${(buf.length / 1024).toFixed(0)} KB) from ${req.ip}`);
    worker.submit(file); // analysed in the background, file deleted afterwards
    res.status(202).json({ ok: true });
  }
);

app.get('/api/latest.jpg', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!latestFrame) {
    return res.status(404).type('text').send('No picture from the ESP32-CAM yet. Power it on and wait 10 seconds.');
  }
  res.set('X-Picture-Age-Seconds', String(Math.round((Date.now() - latestFrame.at) / 1000)));
  res.type('jpeg').send(latestFrame.buf);
});

// A FRESH picture on every request: the server asks the ESP32-CAM for one (http://<cam-ip>/capture).
// The camera's address is learned from its uploads, or set with CAMERA_URL=http://172.20.10.5 in .env.
// If the camera does not answer, the last uploaded picture is sent instead.
//   GET /api/camera.jpg      (the page that shows it: /camera)
function cameraBaseUrl() {
  if (process.env.CAMERA_URL) return process.env.CAMERA_URL.replace(/\/+$/, '');
  if (!latestFrame || !latestFrame.from) return null;
  const ip = latestFrame.from.replace(/^::ffff:/, ''); // IPv4 address written as IPv6 by Node
  return ip.includes(':') ? `http://[${ip}]` : `http://${ip}`;
}

app.get('/api/camera.jpg', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const base = cameraBaseUrl();
  let why = 'camera address not known yet (no upload received and no CAMERA_URL set)';
  if (base) {
    try {
      const r = await fetch(`${base}/capture`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const buf = Buffer.from(await r.arrayBuffer());
      if (r.ok && buf.length > 1000 && buf[0] === 0xff && buf[1] === 0xd8) {
        res.set('X-Picture-Source', 'live');
        res.set('X-Picture-Age-Seconds', '0');
        return res.type('jpeg').send(buf);
      }
      why = `camera at ${base} answered HTTP ${r.status} without a JPEG`;
    } catch (e) {
      why = `camera at ${base} did not answer (${e.name === 'TimeoutError' ? 'timeout' : e.message})`;
    }
  }
  res.set('X-Camera-Error', why);
  if (!latestFrame) {
    return res.status(503).type('text').send(`No picture: ${why}. Power on the ESP32-CAM and wait 10 seconds.`);
  }
  res.set('X-Picture-Source', 'last-upload');
  res.set('X-Picture-Age-Seconds', String(Math.round((Date.now() - latestFrame.at) / 1000)));
  res.type('jpeg').send(latestFrame.buf);
});

app.get('/camera', (req, res) => res.sendFile(path.join(__dirname, 'public', 'camera.html')));

app.get('/api/layout', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const layout = loadLayout();
  if (!layout) return res.status(404).json({ error: 'no parking slots defined yet' });
  res.json(layout);
});

// Live state of the camera parking. Used by the web page and the ESP32 DevKit (GET /api/status).
function currentStatus() {
  const layout = loadLayout();
  const now = Date.now();
  const ageSeconds = state.detectedAt ? Math.round((now - state.detectedAt) / 1000) : null;

  let status;
  if (!layout) status = 'no-layout';
  else if (!state.detectedAt || state.layoutVersion !== layout.version) status = 'waiting';
  else if (ageSeconds > STALE_AFTER_SECONDS) status = 'stale';
  else status = 'live';

  const body = {
    status, // live | stale | waiting | no-layout
    layoutVersion: layout ? layout.version : null,
    ageSeconds,
    occupiedIds: status === 'live' ? [...state.occupied] : [],
  };
  if (status === 'live') {
    body.summary = {
      total: layout.slots.length,
      occupied: state.occupied.size,
      free: layout.slots.length - state.occupied.size,
    };
  }
  return body;
}

app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(currentStatus());
});

// All parkings for the map (from PostgreSQL), with live numbers for the camera parking.
app.get('/api/parkings', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { fromDatabase, parkings } = await db.listParkings();
  const live = currentStatus();
  for (const p of parkings) {
    p.live = null;
    if (p.id === db.CAMERA_PARKING_ID) {
      p.live = { status: live.status, ...(live.summary || {}) };
      const layout = loadLayout();
      if (layout) p.totalLots = layout.slots.length;
    }
  }
  res.json({ database: fromDatabase, parkings });
});

// Saved history of a parking (newest first):  /api/parkings/1/history?limit=50
app.get('/api/parkings/:id/history', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const id = Number(req.params.id);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 1000);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad parking id' });
  const rows = await db.history(id, limit);
  if (rows === null) return res.status(503).json({ error: 'database not connected' });
  res.json({ parkingId: id, history: rows });
});

app.get('/health', (req, res) =>
  res.json({
    ok: true,
    workerReady: state.workerReady,
    lastFrameAt: state.lastFrameAt,
    cameraAddress: latestFrame ? latestFrame.from : null,
    lastError: state.lastError,
    database: db.status(),
  })
);

app.use(express.static(path.join(__dirname, 'public')));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nSmart Parking server running on port ${PORT}`);
  console.log(`  Web page (this laptop): http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        console.log(`  Same Wi-Fi/LAN:         http://${ni.address}:${PORT}`);
        console.log(`  ESP32-CAM upload URL:   http://${ni.address}:${PORT}/upload`);
      }
    }
  }
  console.log(`  Draw slots on the camera picture:  python vision/draw_slots.py`);
  if (!loadLayout()) console.log('\n  No parking slots yet - run the line above once the camera is sending pictures');
  console.log('');
  db.start((msg) => console.log(`[${ts()}] ${msg}`));
});

function shutdown() {
  worker.stop();
  db.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
