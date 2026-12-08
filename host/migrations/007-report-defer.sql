-- A skipped decision goes to the back of the queue for this briefing
-- session. deferred_at is when it was skipped. Null keeps the natural
-- order. The card stays in the briefing and nothing is written to the
-- decision journal. 006 is already applied on hosts that ran the first
-- briefing, so the column cannot be folded into that file.

ALTER TABLE host_report_handles ADD COLUMN deferred_at INTEGER;
