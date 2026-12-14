-- Smart Parking database (PostgreSQL)
-- The server runs this file by itself every time it starts. It is safe to run
-- again and again: it only creates what is missing and never deletes data.
-- You can also run it by hand:  psql -U postgres -d smart_parking -f database/schema.sql

-- 1) Parkings shown on the map (one row = one parking place in the city)
CREATE TABLE IF NOT EXISTS parkings (
  id                 SERIAL PRIMARY KEY,
  name               TEXT             NOT NULL,
  address            TEXT             NOT NULL,
  city               TEXT             NOT NULL DEFAULT 'Almaty',
  latitude           DOUBLE PRECISION NOT NULL CHECK (latitude  BETWEEN -90  AND 90),
  longitude          DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  total_lots         INTEGER          NOT NULL DEFAULT 0 CHECK (total_lots >= 0),
  price_per_hour_kzt INTEGER                   CHECK (price_per_hour_kzt >= 0),
  opening_hours      TEXT,
  has_camera         BOOLEAN          NOT NULL DEFAULT FALSE,
  created_at         TIMESTAMPTZ      NOT NULL DEFAULT now()
);

-- 2) Parking lots (spaces) of each parking. Filled automatically from
--    parking_slots.json (the slots you drew with draw_slots.py).
CREATE TABLE IF NOT EXISTS parking_lots (
  id          SERIAL PRIMARY KEY,
  parking_id  INTEGER     NOT NULL REFERENCES parkings(id) ON DELETE CASCADE,
  lot_number  INTEGER     NOT NULL CHECK (lot_number > 0),
  polygon     JSONB       NOT NULL,          -- corners on the camera picture [[x,y],...]
  is_occupied BOOLEAN,                       -- NULL = not known yet
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (parking_id, lot_number)
);

-- 3) Occupancy history: one row every time the number of free lots changes
CREATE TABLE IF NOT EXISTS occupancy_history (
  id            BIGSERIAL PRIMARY KEY,
  parking_id    INTEGER     NOT NULL REFERENCES parkings(id) ON DELETE CASCADE,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  free_lots     INTEGER     NOT NULL CHECK (free_lots >= 0),
  occupied_lots INTEGER     NOT NULL CHECK (occupied_lots >= 0),
  total_lots    INTEGER     NOT NULL CHECK (total_lots >= 0),
  vehicles_seen INTEGER,
  occupied_ids  INTEGER[]   NOT NULL DEFAULT '{}'  -- which lot numbers were taken
);
CREATE INDEX IF NOT EXISTS occupancy_history_parking_time
  ON occupancy_history (parking_id, recorded_at DESC);

-- Our one parking (id 1). Only added if it is not there yet, so your own
-- edits in pgAdmin are kept. Its camera is the ESP32-CAM.
INSERT INTO parkings (id, name, address, city, latitude, longitude, price_per_hour_kzt, opening_hours, has_camera)
VALUES (1, 'Smart Parking: Republic Square', 'Republic Square, Almaty', 'Almaty', 43.2383, 76.9453, 200, '24/7', TRUE)
ON CONFLICT (id) DO NOTHING;

-- keep the id counter after the rows that exist (so a new parking gets id 2, 3, ...)
SELECT setval(pg_get_serial_sequence('parkings', 'id'), GREATEST((SELECT MAX(id) FROM parkings), 1));
