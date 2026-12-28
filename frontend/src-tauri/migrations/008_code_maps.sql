-- The map of a local folder's code, built on this computer and read by reviews.
CREATE TABLE code_maps (
  account_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  analyzer_version TEXT NOT NULL,
  built_at TEXT NOT NULL,
  PRIMARY KEY (account_id, digest)
);

CREATE TABLE code_map_entries (
  account_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  name TEXT
);

CREATE INDEX code_map_entries_lookup
  ON code_map_entries (account_id, digest, kind, path, line);
