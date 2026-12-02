-- Standardised names: every distinct lens / camera model / country / city value found in the library
-- is mapped to one canonical name, so a loose search ("Canon 45mm f1.2") resolves to the exact stored values.
-- Per owner, because the values come from that owner's own library.
CREATE TABLE standard_names (
  owner_id  TEXT NOT NULL,
  kind      TEXT NOT NULL,                 -- 'lens' | 'model' | 'country' | 'city'
  raw_value TEXT NOT NULL,                 -- the value exactly as stored in assets
  canonical TEXT NOT NULL,                 -- the standardised name
  status    TEXT NOT NULL DEFAULT 'auto',  -- 'auto' (derived) | 'flagged' (needs a look) | 'confirmed' (a person approved it)
  PRIMARY KEY (owner_id, kind, raw_value)
);
CREATE INDEX idx_standard_canonical ON standard_names (owner_id, kind, canonical);

-- Extra names a person taught the system ("my nifty fifty" -> RF50mm F1.8 STM). alias_key is the folded form.
CREATE TABLE name_aliases (
  owner_id  TEXT NOT NULL,
  kind      TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  canonical TEXT NOT NULL,
  PRIMARY KEY (owner_id, kind, alias_key, canonical)
);
