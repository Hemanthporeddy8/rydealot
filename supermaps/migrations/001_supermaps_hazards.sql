-- Rydealot Supermaps: All-India Live Road Hazards D1 Schema
-- Apply with:
--   npx wrangler d1 execute supermaps-db --file=./supermaps/migrations/001_supermaps_hazards.sql

CREATE TABLE IF NOT EXISTS supermaps_hazards (
  id TEXT PRIMARY KEY,
  cell_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  radius_m INTEGER NOT NULL DEFAULT 90,
  penalty REAL NOT NULL DEFAULT 4.0,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  report_count INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_supermaps_hazards_active_expiry
  ON supermaps_hazards (status, expires_at);

CREATE INDEX IF NOT EXISTS idx_supermaps_hazards_type
  ON supermaps_hazards (type, status);
