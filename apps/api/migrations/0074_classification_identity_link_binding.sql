-- Bind every governed evidence classification and lifecycle actor to a currently approved,
-- independently verified Supabase <-> Cloudflare identity link.
-- Existing records remain readable with NULL provenance; new API writes require a link.
PRAGMA foreign_keys = ON;

ALTER TABLE source_capability_evidence_classifications
  ADD COLUMN created_by_identity_link_id TEXT
  REFERENCES tenant_identity_link_requests(id) ON DELETE RESTRICT;

ALTER TABLE source_capability_evidence_classification_events
  ADD COLUMN actor_identity_link_id TEXT
  REFERENCES tenant_identity_link_requests(id) ON DELETE RESTRICT;

CREATE TRIGGER source_capability_evidence_classification_identity_link_guard
BEFORE INSERT ON source_capability_evidence_classifications
WHEN NEW.created_by_identity_link_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM tenant_identity_link_requests il
  WHERE il.id=NEW.created_by_identity_link_id
    AND il.tenant_id=NEW.tenant_id
    AND il.status='approved'
    AND il.cloudflare_subject=NEW.created_by_subject
)
BEGIN
  SELECT RAISE(ABORT, 'classification requires currently approved creator identity link');
END;

CREATE TRIGGER source_capability_evidence_classification_event_identity_link_guard
BEFORE INSERT ON source_capability_evidence_classification_events
WHEN NEW.actor_identity_link_id IS NULL OR NOT EXISTS (
  SELECT 1
  FROM tenant_identity_link_requests il
  JOIN source_capability_evidence_classifications c
    ON c.id=NEW.classification_id AND c.tenant_id=NEW.tenant_id
  WHERE il.id=NEW.actor_identity_link_id
    AND il.tenant_id=NEW.tenant_id
    AND il.status='approved'
    AND il.cloudflare_subject=NEW.actor_subject
    AND (
      (NEW.event_type='submitted'
        AND c.created_by_identity_link_id=NEW.actor_identity_link_id
        AND c.created_by_subject=NEW.actor_subject)
      OR NEW.event_type IN ('approved','rejected','revoked')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'classification event requires currently approved actor identity link');
END;
