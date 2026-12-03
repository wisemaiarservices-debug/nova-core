-- Idempotency ledger for authenticated site-configuration reviewer assignment actions.
-- This migration is storage groundwork only; no HTTP route is enabled here.
PRAGMA foreign_keys = ON;

CREATE TABLE tenant_site_configuration_reviewer_idempotency (
  tenant_id TEXT NOT NULL,
  actor_subject TEXT NOT NULL CHECK (length(trim(actor_subject)) BETWEEN 1 AND 200),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) BETWEEN 1 AND 200),
  operation TEXT NOT NULL CHECK (operation IN ('assign_reviewer', 'revoke_reviewer', 'approve_configuration', 'reject_configuration', 'withdraw_configuration')),
  request_sha256 TEXT NOT NULL CHECK (
    length(request_sha256) = 64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  resource_id TEXT NOT NULL CHECK (length(trim(resource_id)) BETWEEN 1 AND 160),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
  response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, actor_subject, idempotency_key),
  CHECK (
    (status = 'pending' AND response_json IS NULL) OR
    (status = 'completed' AND response_json IS NOT NULL)
  ),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT
);

CREATE INDEX idx_site_configuration_reviewer_idempotency_created
  ON tenant_site_configuration_reviewer_idempotency(created_at);

CREATE TRIGGER site_configuration_reviewer_idempotency_insert_guard
BEFORE INSERT ON tenant_site_configuration_reviewer_idempotency
WHEN NEW.status <> 'pending' OR NEW.response_json IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'reviewer idempotency records must be inserted pending');
END;

CREATE TRIGGER site_configuration_reviewer_idempotency_completion_guard
BEFORE UPDATE ON tenant_site_configuration_reviewer_idempotency
WHEN OLD.status <> 'pending' OR NEW.status <> 'completed'
  OR NEW.tenant_id <> OLD.tenant_id
  OR NEW.actor_subject <> OLD.actor_subject
  OR NEW.idempotency_key <> OLD.idempotency_key
  OR NEW.operation <> OLD.operation
  OR NEW.request_sha256 <> OLD.request_sha256
  OR NEW.resource_id <> OLD.resource_id
  OR OLD.response_json IS NOT NULL
  OR NEW.response_json IS NULL
BEGIN
  SELECT RAISE(ABORT, 'reviewer idempotency permits one pending-to-completed transition');
END;

CREATE TRIGGER site_configuration_reviewer_idempotency_created_at_guard
BEFORE UPDATE ON tenant_site_configuration_reviewer_idempotency
WHEN NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'reviewer idempotency created_at is immutable');
END;

CREATE TRIGGER site_configuration_reviewer_idempotency_delete_guard
BEFORE DELETE ON tenant_site_configuration_reviewer_idempotency
BEGIN
  SELECT RAISE(ABORT, 'reviewer idempotency records cannot be deleted');
END;
