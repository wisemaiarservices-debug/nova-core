-- Protect site-configuration review lifecycle ordering from caller-supplied rowids.
-- Migration 0005 determines the current review state by ORDER BY rowid DESC.
-- SQLite permits INSERT statements to supply rowid explicitly, so immutable
-- events alone do not guarantee that the latest event is the newest transition.
-- Require each inserted event rowid to be exactly one greater than the prior
-- maximum. Ordinary inserts keep SQLite's automatic rowid allocation; attempts
-- to backdate or skip forward abort and roll back the event.
CREATE TRIGGER tenant_site_configuration_events_monotonic_rowid_guard
AFTER INSERT ON tenant_site_configuration_events
WHEN NEW.rowid <> COALESCE(
  (SELECT MAX(rowid)
   FROM tenant_site_configuration_events
   WHERE rowid <> NEW.rowid), 0
) + 1
BEGIN
  SELECT RAISE(ABORT, 'site configuration event rowid must be monotonic');
END;
