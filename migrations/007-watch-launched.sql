-- Missions and tasks this MCP launched. The daemon's get_reply accepts only
-- those missions. The host keeps the same fact in host_missions and does not
-- consult this table.

CREATE TABLE IF NOT EXISTS mcp_watch_launched (
  kind TEXT NOT NULL CHECK (kind IN ('task', 'mission')),
  target TEXT NOT NULL,
  PRIMARY KEY (kind, target)
);
