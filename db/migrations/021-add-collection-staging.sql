-- Managed collection state is separate from the published document indexes.
-- @migration-step persist collection execution and cancellation
CREATE TABLE collection_jobs (
  id TEXT PRIMARY KEY,
  version_id INTEGER REFERENCES versions(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  state TEXT NOT NULL CHECK(json_valid(state)),
  revision INTEGER NOT NULL DEFAULT 0,
  owner TEXT,
  lease_until INTEGER,
  cancel_requested_at INTEGER,
  invalidated_at INTEGER,
  published_at INTEGER,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_collection_active_version ON collection_jobs(version_id)
WHERE status IN ('queued', 'running') AND version_id IS NOT NULL;
CREATE INDEX idx_collection_recovery ON collection_jobs(status, lease_until);

-- @migration-step isolate parsed pages and embedding checkpoints
CREATE TABLE collection_pages (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES collection_jobs(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  content_url TEXT,
  title TEXT NOT NULL,
  depth INTEGER NOT NULL,
  source_content_type TEXT,
  content_type TEXT,
  etag TEXT,
  last_modified TEXT,
  indexed INTEGER NOT NULL DEFAULT 0,
  indexed_identity TEXT,
  UNIQUE(job_id, url)
);
CREATE TABLE collection_chunks (
  page_id INTEGER NOT NULL REFERENCES collection_pages(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  content TEXT NOT NULL,
  metadata TEXT NOT NULL CHECK(json_valid(metadata)),
  embedding BLOB,
  PRIMARY KEY(page_id, sort_order)
);

-- @migration-step fence deleted targets before their foreign key becomes null
CREATE TRIGGER collection_cancel_before_version_delete
BEFORE DELETE ON versions
BEGIN
  UPDATE collection_jobs SET
    status = 'cancelled',
    cancel_requested_at = COALESCE(cancel_requested_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    invalidated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    finished_at = COALESCE(finished_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    owner = NULL, lease_until = NULL, revision = revision + 1,
    state = json_set(state, '$.cancellationReason',
      COALESCE(json_extract(state, '$.cancellationReason'), 'target-deleted'),
      '$.remoteCancellationPending', json('true'))
  WHERE version_id = OLD.id AND published_at IS NULL;
END;
