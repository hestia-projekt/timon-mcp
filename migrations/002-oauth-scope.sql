-- Scope granted at authorization. Rows created before this column stored
-- no scope and were issued as `mcp offline_access`. That remains the default
-- so a refresh token already in use keeps rotating.

ALTER TABLE oauth_requests ADD COLUMN scope TEXT NOT NULL DEFAULT 'mcp offline_access';
ALTER TABLE oauth_codes ADD COLUMN scope TEXT NOT NULL DEFAULT 'mcp offline_access';
ALTER TABLE oauth_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'mcp offline_access';
