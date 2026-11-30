-- Governed evidence classification lifecycle — 0067
-- A classification is bound to one immutable source-capability ID and integer
-- version. Evidence class is never inferred from provider/source labels.
-- Classification and event history are append-only; revocation is terminal.

PRAGMA foreign_keys = ON;

CREATE TABLE source_capability_evidence_classifications (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 160),
  tenant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  asset_id TEXT,
  capability_id TEXT NOT NULL,
  capability_version INTEGER NOT NULL CHECK (capability_version BETWEEN 1 AND 1000000),
  evidence_class TEXT NOT NULL CHECK (evidence_class IN (
    'field_observation',
    'provider_observation',
    'satellite_derived',
    'reanalysis',
    'gridded_model_product',
    'model_estimate',
    'scenario_simulation'
  )),
  classification_sha256 TEXT NOT NULL CHECK (
    length(classification_sha256)=64
    AND classification_sha256 NOT GLOB '*[^a-f0-9]*'
  ),
  created_by_subject TEXT NOT NULL CHECK (length(trim(created_by_subject)) BETWEEN 1 AND 200),
  request_id TEXT NOT NULL UNIQUE CHECK (length(trim(request_id)) BETWEEN 1 AND 160),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (id,tenant_id,site_id,source_id,capability_id,capability_version),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id,tenant_id) REFERENCES sites(id,tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE RESTRICT,
  FOREIGN KEY (capability_id) REFERENCES source_capabilities(id) ON DELETE RESTRICT,
  FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE RESTRICT
);

-- Multiple immutable classifications may exist for one capability version after
-- rejection/revocation and replacement. The resolver accepts exactly one latest
-- approved record; concurrent/duplicate approved records yield an ambiguous result.
CREATE INDEX source_capability_evidence_classification_scope_version
  ON source_capability_evidence_classifications(
    tenant_id,site_id,source_id,COALESCE(asset_id,''),capability_id,capability_version
  );

CREATE INDEX source_capability_evidence_classification_scope
  ON source_capability_evidence_classifications(
    tenant_id,site_id,source_id,capability_id,capability_version
  );

CREATE TABLE source_capability_evidence_classification_events (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 160),
  classification_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version INTEGER NOT NULL CHECK (capability_version BETWEEN 1 AND 1000000),
  actor_subject TEXT NOT NULL CHECK (length(trim(actor_subject)) BETWEEN 1 AND 200),
  event_type TEXT NOT NULL CHECK (event_type IN ('submitted','approved','rejected','revoked')),
  reviewed_classification_sha256 TEXT NOT NULL CHECK (
    length(reviewed_classification_sha256)=64
    AND reviewed_classification_sha256 NOT GLOB '*[^a-f0-9]*'
  ),
  reason TEXT,
  request_id TEXT NOT NULL UNIQUE CHECK (length(trim(request_id)) BETWEEN 1 AND 160),
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (classification_id,event_type),
  FOREIGN KEY (
    classification_id,tenant_id,site_id,source_id,capability_id,capability_version
  ) REFERENCES source_capability_evidence_classifications(
    id,tenant_id,site_id,source_id,capability_id,capability_version
  ) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id,tenant_id) REFERENCES sites(id,tenant_id) ON DELETE RESTRICT,
  CHECK (
    (event_type IN ('submitted','approved') AND reason IS NULL)
    OR (event_type IN ('rejected','revoked') AND length(trim(reason)) BETWEEN 1 AND 2000)
  )
);

CREATE INDEX source_capability_evidence_classification_events_timeline
  ON source_capability_evidence_classification_events(
    tenant_id,classification_id,occurred_at DESC,id
  );

CREATE TRIGGER source_capability_evidence_classification_insert_guard
BEFORE INSERT ON source_capability_evidence_classifications
WHEN NOT EXISTS (
  SELECT 1
  FROM source_capabilities c
  JOIN sources src ON src.id=c.source_id AND src.tenant_id=c.tenant_id
    AND src.site_id=c.site_id AND src.module=c.module AND src.verification_status='verified'
  JOIN tenants t ON t.id=NEW.tenant_id AND t.status='active'
  JOIN sites s ON s.id=NEW.site_id AND s.tenant_id=NEW.tenant_id AND s.status='active'
  JOIN tenant_memberships m ON m.tenant_id=NEW.tenant_id
    AND m.subject=NEW.created_by_subject AND m.status='active'
    AND m.role IN ('tenant_owner','tenant_admin')
  JOIN tenant_resource_grants g ON g.tenant_id=NEW.tenant_id
    AND g.subject=NEW.created_by_subject AND g.resource_type='site'
    AND g.resource_id=NEW.site_id AND g.action='read'
  JOIN audit_events a ON a.tenant_id=NEW.tenant_id
    AND a.actor_type='operator' AND a.actor_id=NEW.created_by_subject
    AND a.action='source_capability_evidence_classification.created'
    AND a.entity_type='source_capability_evidence_classification'
    AND a.entity_id=NEW.id AND a.request_id=NEW.request_id
  JOIN source_capability_events ce ON ce.capability_id=c.id
    AND ce.id=(SELECT latest.id FROM source_capability_events latest
      WHERE latest.capability_id=c.id ORDER BY latest.rowid DESC LIMIT 1)
    AND ce.event_type='approved'
  WHERE c.id=NEW.capability_id AND c.tenant_id=NEW.tenant_id
    AND c.site_id=NEW.site_id AND c.source_id=NEW.source_id
    AND c.asset_id IS NEW.asset_id AND c.version=NEW.capability_version
    AND c.status='approved'
    AND (NEW.asset_id IS NULL OR EXISTS (
      SELECT 1 FROM assets a2 WHERE a2.id=NEW.asset_id
        AND a2.tenant_id=NEW.tenant_id AND a2.site_id=NEW.site_id
        AND a2.status='active'
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'evidence classification requires exact approved capability scope, active owner/admin, site grant and audit');
END;

CREATE TRIGGER source_capability_evidence_classification_events_insert_guard
BEFORE INSERT ON source_capability_evidence_classification_events
WHEN NOT EXISTS (
  SELECT 1
  FROM source_capability_evidence_classifications c
  JOIN source_capabilities cap ON cap.id=c.capability_id
    AND cap.tenant_id=c.tenant_id AND cap.site_id=c.site_id
    AND cap.source_id=c.source_id AND cap.asset_id IS c.asset_id
    AND cap.version=c.capability_version AND cap.status='approved'
  JOIN sources src ON src.id=c.source_id AND src.tenant_id=c.tenant_id
    AND src.site_id=c.site_id AND src.verification_status='verified'
  JOIN tenants t ON t.id=NEW.tenant_id AND t.status='active'
  JOIN sites s ON s.id=NEW.site_id AND s.tenant_id=NEW.tenant_id AND s.status='active'
  JOIN audit_events a ON a.tenant_id=NEW.tenant_id
    AND a.actor_type='operator' AND a.actor_id=NEW.actor_subject
    AND a.action='source_capability_evidence_classification.' || NEW.event_type
    AND a.entity_type='source_capability_evidence_classification'
    AND a.entity_id=NEW.classification_id AND a.request_id=NEW.request_id
  WHERE c.id=NEW.classification_id AND c.tenant_id=NEW.tenant_id
    AND c.site_id=NEW.site_id AND c.source_id=NEW.source_id
    AND c.capability_id=NEW.capability_id
    AND c.capability_version=NEW.capability_version
    AND c.classification_sha256=NEW.reviewed_classification_sha256
    AND (
      (NEW.event_type='submitted'
        AND NEW.actor_subject=c.created_by_subject
        AND EXISTS (
          SELECT 1 FROM tenant_memberships m
          JOIN tenants t ON t.id=m.tenant_id AND t.status='active'
          JOIN sites s ON s.tenant_id=m.tenant_id AND s.id=c.site_id AND s.status='active'
          WHERE m.tenant_id=c.tenant_id AND m.subject=NEW.actor_subject
            AND m.status='active' AND m.role IN ('tenant_owner','tenant_admin')
        )
        AND EXISTS (
          SELECT 1 FROM tenant_resource_grants g
          WHERE g.tenant_id=c.tenant_id AND g.subject=NEW.actor_subject
            AND g.resource_type='site' AND g.resource_id=c.site_id AND g.action='read'
        )
        AND NOT EXISTS (
          SELECT 1 FROM source_capability_evidence_classification_events e
          WHERE e.classification_id=c.id
        ))
      OR
      (NEW.event_type IN ('approved','rejected')
        AND NEW.actor_subject<>c.created_by_subject
        AND EXISTS (
          SELECT 1 FROM tenant_source_reviewers r
          JOIN tenant_memberships m ON m.tenant_id=r.tenant_id
            AND m.subject=r.reviewer_subject AND m.status='active'
          WHERE r.tenant_id=c.tenant_id AND r.site_id=c.site_id
            AND r.reviewer_subject=NEW.actor_subject AND r.status='active'
        )
        AND EXISTS (
          SELECT 1 FROM tenant_resource_grants g
          WHERE g.tenant_id=c.tenant_id AND g.subject=NEW.actor_subject
            AND g.resource_type='site' AND g.resource_id=c.site_id AND g.action='read'
        )
        AND EXISTS (
          SELECT 1 FROM source_capability_evidence_classification_events e
          WHERE e.classification_id=c.id AND e.event_type='submitted'
            AND e.id=(SELECT latest.id
              FROM source_capability_evidence_classification_events latest
              WHERE latest.classification_id=c.id
              ORDER BY latest.rowid DESC LIMIT 1)
        ))
      OR
      (NEW.event_type='revoked'
        AND NEW.actor_subject<>c.created_by_subject
        AND EXISTS (
          SELECT 1 FROM tenant_source_reviewers r
          JOIN tenant_memberships m ON m.tenant_id=r.tenant_id
            AND m.subject=r.reviewer_subject AND m.status='active'
          WHERE r.tenant_id=c.tenant_id AND r.site_id=c.site_id
            AND r.reviewer_subject=NEW.actor_subject AND r.status='active'
        )
        AND EXISTS (
          SELECT 1 FROM tenant_resource_grants g
          WHERE g.tenant_id=c.tenant_id AND g.subject=NEW.actor_subject
            AND g.resource_type='site' AND g.resource_id=c.site_id AND g.action='read'
        )
        AND EXISTS (
          SELECT 1 FROM source_capability_evidence_classification_events e
          WHERE e.classification_id=c.id AND e.event_type='approved'
            AND e.id=(SELECT latest.id
              FROM source_capability_evidence_classification_events latest
              WHERE latest.classification_id=c.id
              ORDER BY latest.rowid DESC LIMIT 1)
        ))
    )
)
BEGIN
  SELECT RAISE(ABORT, 'classification event requires exact digest, valid lifecycle and independent active reviewer');
END;

CREATE TRIGGER source_capability_evidence_classification_events_monotonic_rowid_guard
AFTER INSERT ON source_capability_evidence_classification_events
WHEN NEW.rowid <> COALESCE(
  (SELECT MAX(rowid)
   FROM source_capability_evidence_classification_events
   WHERE rowid<>NEW.rowid),0
) + 1
BEGIN
  SELECT RAISE(ABORT, 'classification event rowid must be monotonic');
END;

CREATE TRIGGER source_capability_evidence_classifications_immutable_update
BEFORE UPDATE ON source_capability_evidence_classifications
BEGIN SELECT RAISE(ABORT, 'evidence classifications are immutable; create a replacement'); END;

CREATE TRIGGER source_capability_evidence_classifications_immutable_delete
BEFORE DELETE ON source_capability_evidence_classifications
BEGIN SELECT RAISE(ABORT, 'evidence classifications cannot be deleted'); END;

CREATE TRIGGER source_capability_evidence_classification_events_immutable_update
BEFORE UPDATE ON source_capability_evidence_classification_events
BEGIN SELECT RAISE(ABORT, 'evidence classification events are immutable'); END;

CREATE TRIGGER source_capability_evidence_classification_events_immutable_delete
BEFORE DELETE ON source_capability_evidence_classification_events
BEGIN SELECT RAISE(ABORT, 'evidence classification events cannot be deleted'); END;
