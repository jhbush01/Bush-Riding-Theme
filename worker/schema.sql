-- Bush Riding Map — community route submissions.
CREATE TABLE IF NOT EXISTS submissions (
  id               TEXT PRIMARY KEY,
  status           TEXT NOT NULL DEFAULT 'pending',  -- pending | published | rejected
  name             TEXT NOT NULL,
  region           TEXT NOT NULL,
  state            TEXT,                              -- AU state/territory (QLD, NSW, ...)
  country          TEXT DEFAULT 'Australia',
  difficulty       TEXT NOT NULL,                     -- groomed | rocky | proper-mud
  surface          TEXT,
  description      TEXT,
  distance_km      REAL,
  elevation_gain_m INTEGER,
  marker_lng       REAL,
  marker_lat       REAL,
  coords           TEXT,                              -- JSON [[lng,lat], ...] (downsampled)
  gpx_key          TEXT,                              -- R2 object key
  photo_key        TEXT,                              -- R2 object key (nullable)
  contributor      TEXT,                              -- full name, shown as "Contributed by"
  contributor_url  TEXT,                              -- optional Strava/RWGPS/website link
  strava_route_url TEXT,
  start_place      TEXT,                              -- "Mount Glorious Rd, Mount Glorious" — reverse-geocoded start, editable                              -- optional strava.com/routes/<id> (or strava.app.link) — "Open in Strava"
  email            TEXT,
  created_at       TEXT,
  reviewed_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_status ON submissions (status);

-- Store pre-orders (sold-out products): one row per email + product + size.
-- The Worker also creates this on first use (ensurePreordersTable).
CREATE TABLE IF NOT EXISTS preorders (
  email      TEXT NOT NULL,
  product    TEXT NOT NULL,                -- product handle, e.g. bush-riding-shorts
  variant    TEXT NOT NULL,                -- "M / Black"
  title      TEXT,
  options    TEXT,                         -- JSON {options:{Size:"M"}, extra:["Black"]}
  source     TEXT,                         -- home-hero | home-feature | product
  page       TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  times      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (email, product, variant)
);
