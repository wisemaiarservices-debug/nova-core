-- Site configuration snapshots may only be created for an active site.
-- This database guard is authoritative even when a future caller bypasses
-- application preflight. Existing immutable history remains readable.
PRAGMA foreign_keys = ON;

CREATE TRIGGER tenant_site_configurations_active_site_insert_guard
BEFORE INSERT ON tenant_site_configurations
WHEN NOT EXISTS (
  SELECT 1 FROM sites s
  WHERE s.id = NEW.site_id
    AND s.tenant_id = NEW.tenant_id
    AND s.status = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'configuration write requires an active site');
END;
