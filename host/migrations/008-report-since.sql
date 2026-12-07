-- The briefing period travels with the marker. `decide` reloads that
-- period, so a point issued by a 7-day briefing is still found when the
-- call itself does not repeat `since`. 006 and 007 are already applied
-- on hosts that ran the first briefing, so the column cannot be folded
-- into those files.

ALTER TABLE host_report_handles ADD COLUMN since_ms INTEGER;
