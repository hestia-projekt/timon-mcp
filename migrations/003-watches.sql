-- Follow-up watches, inbox events, and the emit ledger.
-- A row in mcp_watch_emit is written in the same transaction as the inbox
-- event, before any webhook or Telegram send. A restart cannot send twice.
-- Purging an inbox row does not delete the emit row.

CREATE TABLE IF NOT EXISTS mcp_watches (
  id INTEGER PRIMARY KEY,
  subscriber TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('task', 'mission', 'project', 'workspace', 'workflow_run')),
  target TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  project TEXT,
  alert_on TEXT,
  alert_channel TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (subscriber, kind, target)
);

CREATE INDEX IF NOT EXISTS mcp_watches_subscriber ON mcp_watches (subscriber);

CREATE TABLE IF NOT EXISTS mcp_watch_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber TEXT NOT NULL,
  event TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  spoken TEXT NOT NULL,
  payload TEXT NOT NULL,
  actions TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE INDEX IF NOT EXISTS mcp_watch_events_unread ON mcp_watch_events (subscriber, delivered_at, seq);

CREATE TABLE IF NOT EXISTS mcp_watch_emit (
  dedup_key TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  push TEXT NOT NULL DEFAULT 'none'
);

CREATE TABLE IF NOT EXISTS mcp_watch_seen (
  watch_id INTEGER NOT NULL,
  target_kind TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (watch_id, target_kind, target)
);

CREATE TABLE IF NOT EXISTS mcp_watch_cursor (
  subscriber TEXT PRIMARY KEY,
  cursor INTEGER NOT NULL
);
