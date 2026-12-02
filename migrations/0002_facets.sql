-- Small lookup of distinct lens / camera / place names per owner. A text filter ("45mm") is resolved
-- against this tiny table first, then the big table is read through its index, so a search reads
-- roughly as many rows as it returns instead of scanning the whole library.
CREATE TABLE facets (
  owner_id TEXT NOT NULL,
  kind     TEXT NOT NULL,   -- 'lens' | 'model' | 'country' | 'city'
  value    TEXT NOT NULL,
  PRIMARY KEY (owner_id, kind, value)
);
CREATE INDEX idx_assets_country ON assets (owner_id, country);
CREATE INDEX idx_assets_city    ON assets (owner_id, city);
