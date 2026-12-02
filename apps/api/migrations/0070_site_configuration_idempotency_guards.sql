-- Harden site configuration idempotency against forged completion and timestamp mutation.
-- Apply after 0069_site_configuration_event_rowid_order.sql.
PRAGMA foreign_keys = ON;

-- Every idempotency reservation must begin pending and without a response.
-- Completion is permitted only through the existing guarded UPDATE transition.
CREATE TRIGGER site_configuration_idempotency_pending_insert_guard
BEFORE INSERT ON tenant_site_configuration_idempotency
WHEN NEW.status <> 'pending' OR NEW.response_json IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'idempotency records must be inserted pending without a response');
END;

-- created_at is immutable, including during the one permitted completion update.
CREATE TRIGGER site_configuration_idempotency_created_at_immutable_guard
BEFORE UPDATE ON tenant_site_configuration_idempotency
WHEN NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'idempotency created_at is immutable');
END;
