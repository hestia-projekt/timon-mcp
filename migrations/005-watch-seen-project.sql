-- Project of a target a watch has already recorded.
-- A workspace watch does not store that project on its own row, so the
-- omission of finished tasks reads it from here.

ALTER TABLE mcp_watch_seen ADD COLUMN project TEXT;
