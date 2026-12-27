-- What the desktop app shows on launch before it has been fetched again.
CREATE TABLE query_cache (
  account_id TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  query_key TEXT NOT NULL,
  data TEXT NOT NULL,
  data_updated_at INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  PRIMARY KEY (account_id, query_hash)
);

-- The account whose data may be shown before its session is confirmed.
CREATE TABLE query_cache_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  account_id TEXT NOT NULL,
  projects_synced_at TEXT
);
