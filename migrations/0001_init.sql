-- Library index: one row per image, metadata only (no photos, previews or develop settings).
-- Every row is owned by an Adobe catalog id taken from the signed-in user's own token.
CREATE TABLE assets (
  owner_id    TEXT NOT NULL,
  asset_id    TEXT NOT NULL,
  captured_at TEXT,           -- UTC ISO 8601
  updated_at  TEXT,           -- Adobe's `updated`, UTC ISO 8601
  file_name   TEXT,
  make        TEXT,
  model       TEXT,
  lens        TEXT,
  focal_mm    REAL,
  aperture    REAL,           -- f-number
  shutter_s   REAL,           -- exposure time in seconds
  iso         INTEGER,
  width       INTEGER,
  height      INTEGER,
  country     TEXT,
  city        TEXT,
  seen_run    TEXT NOT NULL,  -- id of the full sync that last saw this row (to detect deletions)
  PRIMARY KEY (owner_id, asset_id)
);
CREATE INDEX idx_assets_captured ON assets (owner_id, captured_at);
CREATE INDEX idx_assets_lens     ON assets (owner_id, lens);
CREATE INDEX idx_assets_model    ON assets (owner_id, model);

-- Sync progress per owner, so a sync can stop and resume across requests.
CREATE TABLE sync_state (
  owner_id        TEXT PRIMARY KEY,
  status          TEXT NOT NULL,   -- 'syncing' | 'complete'
  mode            TEXT NOT NULL,   -- 'full' | 'incremental'
  next_url        TEXT,            -- Adobe's next-page link while a sync is in progress
  since           TEXT,            -- updated_since used by the current incremental run
  run_id          TEXT NOT NULL,
  run_started_at  TEXT NOT NULL,   -- becomes the new high-water mark when the run completes
  high_water      TEXT,            -- everything updated before this is already in the index
  rows_synced     INTEGER NOT NULL DEFAULT 0,
  last_full_at    TEXT,
  last_checked_at TEXT,
  last_error      TEXT,
  updated_at      TEXT NOT NULL
);
