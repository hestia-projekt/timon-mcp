-- Occurrence of a terminal entry, and the baseline flag of a project watch.
-- occurrence counts non-terminal → terminal passages for one watch and one
-- target. It is part of the dedup key, so a second block is a new event and a
-- restart of the same passage is not. baselined is 1 after a project or
-- workspace watch has recorded the board that already existed.

ALTER TABLE mcp_watch_seen ADD COLUMN occurrence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mcp_watches ADD COLUMN baselined INTEGER NOT NULL DEFAULT 0;
