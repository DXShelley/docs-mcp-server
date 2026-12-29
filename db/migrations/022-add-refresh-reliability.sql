-- Existing content becomes an unverified baseline; a migration is not a freshness check.
CREATE TABLE version_refresh (
  version_id INTEGER PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'manual' CHECK(mode IN ('manual', 'tracking', 'fixed')),
  batch_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  published_at INTEGER,
  checked_at INTEGER,
  verified_at INTEGER,
  queried_at INTEGER,
  next_attempt_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  last_error TEXT
);
INSERT INTO version_refresh(version_id) SELECT id FROM versions;
CREATE TRIGGER refresh_after_version_insert AFTER INSERT ON versions BEGIN
  INSERT INTO version_refresh(version_id) VALUES (NEW.id);
END;
CREATE TABLE collection_worker (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
