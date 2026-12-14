'use strict';

// PostgreSQL storage for the Smart Parking server.
//
// What is stored (tables are in database/schema.sql):
//   parkings           - parkings shown on the map (name, address, position, lots, price...)
//   parking_lots       - each lot (space) of a parking, copied from parking_slots.json
//   occupancy_history  - a new row every time the number of free lots changes
//
// If the database is not running, the server keeps working (the ESP32s, camera and
// web page are not affected): the map then shows the built-in parking below and this
// module tries to connect again every 15 seconds.

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const SCHEMA_FILE = path.join(__dirname, 'database', 'schema.sql');
const RETRY_MS = 15000;

// The parking the ESP32-CAM watches (its id in the "parkings" table).
const CAMERA_PARKING_ID = Number(process.env.CAMERA_PARKING_ID) || 1;

// Shown on the map only while the database cannot be reached.
const FALLBACK_PARKINGS = [
  {
    id: 1,
    name: 'Smart Parking: Republic Square',
    address: 'Republic Square, Almaty',
    city: 'Almaty',
    latitude: 43.2383,
    longitude: 76.9453,
    totalLots: 0,
    pricePerHourKzt: 200,
    openingHours: '24/7',
    hasCamera: true,
  },
];

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.PGPORT) || 5432,
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || '',
  database: process.env.PGDATABASE || 'smart_parking',
  max: 5,
  connectionTimeoutMillis: 3000,
});

let log = (msg) => console.log(msg);
let ready = false;
let lastError = null;
let retryTimer = null;

let pendingLayout = null; // newest slot layout, written once the database is reachable
let syncedLayoutVersion = null;
let lastRecordedKey = null; // to store history only when something changed

pool.on('error', (e) => markDown(e)); // an idle connection broke (e.g. PostgreSQL stopped)

// ------------------------------------------------------------------ connecting
function explain(e) {
  const db = pool.options.database;
  if (e.code === 'ECONNREFUSED') return 'PostgreSQL is not running on ' + `${pool.options.host}:${pool.options.port}`;
  if (e.code === '28P01') return `wrong password for user "${pool.options.user}" (check PGPASSWORD in .env)`;
  if (e.code === '3D000') return `database "${db}" does not exist (create it in pgAdmin: Databases > Create > Database)`;
  if (/password must be a string|SASL/i.test(e.message)) return 'no password set (put PGPASSWORD in the .env file)';
  return e.message;
}

function markDown(e) {
  if (ready) log(`[db] lost connection: ${explain(e)}`);
  ready = false;
  lastError = explain(e);
  if (!retryTimer) retryTimer = setTimeout(connect, RETRY_MS);
  retryTimer.unref?.();
}

async function connect() {
  retryTimer = null;
  try {
    await pool.query(fs.readFileSync(SCHEMA_FILE, 'utf8')); // creates missing tables, adds parking 1
    const wasDown = !ready;
    ready = true;
    lastError = null;
    if (wasDown) {
      const { host, port, database } = pool.options;
      log(`[db] connected to PostgreSQL database "${database}" on ${host}:${port}`);
    }
    syncedLayoutVersion = null; // write the layout again in case the tables were re-created
    if (pendingLayout) await syncLayout(pendingLayout);
  } catch (e) {
    log(`[db] cannot use the database: ${explain(e)}. The website still works; retrying in ${RETRY_MS / 1000}s`);
    markDown(e);
  }
}

function start(logger) {
  if (logger) log = logger;
  return connect();
}

// Runs fn(client) inside one transaction. Returns false (and starts reconnecting) on failure.
async function transaction(fn) {
  if (!ready) return false;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await fn(client);
    await client.query('COMMIT');
    return true;
  } catch (e) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    log(`[db] write failed: ${explain(e)}`);
    if (!e.code || /^(08|57P)/.test(e.code) || e.code === 'ECONNREFUSED') markDown(e);
    return false;
  } finally {
    if (client) client.release();
  }
}

// ------------------------------------------------------------------ writing
// Copies the slots from parking_slots.json into parking_lots and updates total_lots.
async function syncLayout(layout) {
  pendingLayout = layout;
  if (!ready || layout.version === syncedLayoutVersion) return;
  const ok = await transaction(async (c) => {
    const numbers = layout.slots.map((s) => s.id);
    const polygons = layout.slots.map((s) => JSON.stringify(s.points));
    await c.query('DELETE FROM parking_lots WHERE parking_id = $1 AND NOT (lot_number = ANY($2::int[]))', [
      CAMERA_PARKING_ID,
      numbers,
    ]);
    await c.query(
      `INSERT INTO parking_lots (parking_id, lot_number, polygon)
       SELECT $1, n, p FROM unnest($2::int[], $3::jsonb[]) AS t(n, p)
       ON CONFLICT (parking_id, lot_number) DO UPDATE
         SET is_occupied = CASE WHEN parking_lots.polygon = EXCLUDED.polygon THEN parking_lots.is_occupied END,
             polygon     = EXCLUDED.polygon,
             updated_at  = now()`,
      [CAMERA_PARKING_ID, numbers, polygons]
    );
    await c.query('UPDATE parkings SET total_lots = $2 WHERE id = $1', [CAMERA_PARKING_ID, numbers.length]);
  });
  if (ok) {
    syncedLayoutVersion = layout.version;
    lastRecordedKey = null;
    log(`[db] saved ${layout.slots.length} parking lots for parking ${CAMERA_PARKING_ID}`);
  }
}

// Saves a new detection result, but only when it differs from the last saved one.
async function recordResult({ total, occupiedIds, cars }) {
  const ids = [...occupiedIds].sort((a, b) => a - b);
  const key = `${total}:${ids.join(',')}`;
  if (!ready || key === lastRecordedKey) return;
  const ok = await transaction(async (c) => {
    await c.query(
      `UPDATE parking_lots SET is_occupied = (lot_number = ANY($2::int[])), updated_at = now()
       WHERE parking_id = $1`,
      [CAMERA_PARKING_ID, ids]
    );
    await c.query(
      `INSERT INTO occupancy_history (parking_id, free_lots, occupied_lots, total_lots, vehicles_seen, occupied_ids)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [CAMERA_PARKING_ID, total - ids.length, ids.length, total, cars, ids]
    );
  });
  if (ok) lastRecordedKey = key;
}

// ------------------------------------------------------------------ reading
async function listParkings() {
  if (ready) {
    try {
      const { rows } = await pool.query(
        `SELECT id, name, address, city, latitude, longitude, total_lots, price_per_hour_kzt, opening_hours, has_camera
         FROM parkings ORDER BY id`
      );
      return {
        fromDatabase: true,
        parkings: rows.map((r) => ({
          id: r.id,
          name: r.name,
          address: r.address,
          city: r.city,
          latitude: r.latitude,
          longitude: r.longitude,
          totalLots: r.total_lots,
          pricePerHourKzt: r.price_per_hour_kzt,
          openingHours: r.opening_hours,
          hasCamera: r.has_camera,
        })),
      };
    } catch (e) {
      markDown(e);
    }
  }
  return { fromDatabase: false, parkings: FALLBACK_PARKINGS.map((p) => ({ ...p })) };
}

async function history(parkingId, limit) {
  if (!ready) return null;
  try {
    const { rows } = await pool.query(
      `SELECT recorded_at, free_lots, occupied_lots, total_lots, vehicles_seen, occupied_ids
       FROM occupancy_history WHERE parking_id = $1 ORDER BY recorded_at DESC LIMIT $2`,
      [parkingId, limit]
    );
    return rows.map((r) => ({
      recordedAt: r.recorded_at,
      free: r.free_lots,
      occupied: r.occupied_lots,
      total: r.total_lots,
      vehiclesSeen: r.vehicles_seen,
      occupiedIds: r.occupied_ids,
    }));
  } catch (e) {
    markDown(e);
    return null;
  }
}

function status() {
  return { connected: ready, error: lastError };
}

async function stop() {
  clearTimeout(retryTimer);
  await pool.end().catch(() => {});
}

module.exports = { CAMERA_PARKING_ID, start, stop, status, syncLayout, recordResult, listParkings, history };
