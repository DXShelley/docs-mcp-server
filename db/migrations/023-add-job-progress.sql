-- Presentation history is deliberately independent of collection execution identities.
CREATE TABLE job_progress (
  job_id TEXT PRIMARY KEY,
  snapshot TEXT NOT NULL,
  activity TEXT NOT NULL,
  finished_at INTEGER
);
CREATE INDEX job_progress_retention ON job_progress(finished_at);
CREATE TABLE job_progress_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES job_progress(job_id) ON DELETE CASCADE,
  event TEXT NOT NULL
);
CREATE INDEX job_progress_event_order ON job_progress_events(job_id, sequence);
