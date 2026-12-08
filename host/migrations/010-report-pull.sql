-- The pull row travels with the marker. `decide` does not call GitHub, and
-- the in-memory pull map is empty after a restart, so the row has to be
-- here for a live handle to resolve. 006 is already applied on hosts that
-- ran a briefing, so this column cannot be folded into that file.

ALTER TABLE host_report_handles ADD COLUMN pull_json TEXT;
