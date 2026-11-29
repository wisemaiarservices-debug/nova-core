-- Protect source capability lifecycle ordering from caller-supplied rowids.
-- The observation commit guard selects the latest capability event by rowid.
-- Unlike evidence and data-rights events, this stream did not yet have a monotonic
-- rowid guard. A caller-supplied forward/backdated rowid could therefore alter the
-- effective lifecycle state used by subsequent observation writes.
CREATE TRIGGER source_capability_events_monotonic_rowid_guard
AFTER INSERT ON source_capability_events
WHEN NEW.rowid <> COALESCE(
  (SELECT MAX(rowid) FROM source_capability_events WHERE rowid <> NEW.rowid), 0
) + 1
BEGIN
  SELECT RAISE(ABORT, 'source capability event rowid must be monotonic');
END;
