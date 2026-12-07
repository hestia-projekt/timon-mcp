-- Spoken-report handles. The object key stays here: the tool result
-- speaks "point 1", never the mission, the card, or the pull request.
-- A row expires with the briefing session. Consumed decisions stay
-- until then so the same card is not offered twice.

CREATE TABLE IF NOT EXISTS host_report_handles (
  object_key TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS host_report_handles_updated ON host_report_handles (updated_at);
