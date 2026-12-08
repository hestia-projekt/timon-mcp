-- The briefing scope travels with the marker. `decide` reloads that
-- scope when the call does not name one, and reads the marker from its
-- object, so a full ceiling cannot hide it. 006, 007, and 008 are already
-- applied on hosts that ran a briefing, so these columns cannot be folded
-- into those files.

ALTER TABLE host_report_handles ADD COLUMN scope TEXT;
ALTER TABLE host_report_handles ADD COLUMN slug TEXT;
