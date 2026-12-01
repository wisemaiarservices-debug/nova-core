-- Atomic idempotency ledgers for governed evidence classification API.
-- Runtime writes remain source-only until the authenticated routes are merged and provisioned.

CREATE TABLE source_capability_evidence_classification_create_requests (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 160),
  tenant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  actor_subject TEXT NOT NULL CHECK (length(trim(actor_subject)) BETWEEN 1 AND 200),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) BETWEEN 1 AND 160),
  request_sha256 TEXT NOT NULL CHECK (length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^a-f0-9]*'),
  classification_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  classification_request_id TEXT NOT NULL,
  event_request_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tenant_id,site_id,capability_id,actor_subject,idempotency_key),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id,tenant_id) REFERENCES sites(id,tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (capability_id) REFERENCES source_capabilities(id) ON DELETE RESTRICT,
  FOREIGN KEY (classification_id) REFERENCES source_capability_evidence_classifications(id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES source_capability_evidence_classification_events(id) ON DELETE RESTRICT
);

CREATE TABLE source_capability_evidence_classification_event_requests (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 160),
  tenant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  classification_id TEXT NOT NULL,
  actor_subject TEXT NOT NULL CHECK (length(trim(actor_subject)) BETWEEN 1 AND 200),
  event_type TEXT NOT NULL CHECK (event_type IN ('approved','rejected','revoked')),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) BETWEEN 1 AND 160),
  request_sha256 TEXT NOT NULL CHECK (length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^a-f0-9]*'),
  event_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tenant_id,site_id,classification_id,actor_subject,idempotency_key),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id,tenant_id) REFERENCES sites(id,tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (classification_id) REFERENCES source_capability_evidence_classifications(id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES source_capability_evidence_classification_events(id) ON DELETE RESTRICT
);

CREATE TRIGGER source_capability_evidence_classification_create_requests_immutable_update
BEFORE UPDATE ON source_capability_evidence_classification_create_requests
BEGIN SELECT RAISE(ABORT, 'classification idempotency records are immutable'); END;

CREATE TRIGGER source_capability_evidence_classification_create_requests_immutable_delete
BEFORE DELETE ON source_capability_evidence_classification_create_requests
BEGIN SELECT RAISE(ABORT, 'classification idempotency records cannot be deleted'); END;

CREATE TRIGGER source_capability_evidence_classification_event_requests_immutable_update
BEFORE UPDATE ON source_capability_evidence_classification_event_requests
BEGIN SELECT RAISE(ABORT, 'classification event idempotency records are immutable'); END;

CREATE TRIGGER source_capability_evidence_classification_event_requests_immutable_delete
BEFORE DELETE ON source_capability_evidence_classification_event_requests
BEGIN SELECT RAISE(ABORT, 'classification event idempotency records cannot be deleted'); END;
