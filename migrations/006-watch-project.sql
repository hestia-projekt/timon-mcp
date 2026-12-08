-- Baseline of one project for one watch.
-- A workspace watch records each member on its own. A project that joins
-- after the first pass stays quiet until its own page cycle has finished.
-- The cycle has to start at page 1 after the watch, or the project, was added.

CREATE TABLE IF NOT EXISTS mcp_watch_project (
  watch_id INTEGER NOT NULL,
  project TEXT NOT NULL,
  baselined INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (watch_id, project)
);
