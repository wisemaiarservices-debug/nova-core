-- Dedicated independent reviewers for immutable site configuration snapshots.
-- Assignment is tenant/site scoped; review authority is separate from source review.
PRAGMA foreign_keys = ON;

CREATE TABLE tenant_site_configuration_reviewers (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 160),
  tenant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  reviewer_subject TEXT NOT NULL CHECK (length(trim(reviewer_subject)) BETWEEN 1 AND 200),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  assigned_by_subject TEXT NOT NULL CHECK (length(trim(assigned_by_subject)) BETWEEN 1 AND 200),
  evidence_ref TEXT NOT NULL CHECK (length(trim(evidence_ref)) BETWEEN 1 AND 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, tenant_id, site_id, reviewer_subject),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id, tenant_id) REFERENCES sites(id, tenant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX idx_site_configuration_reviewer_active
  ON tenant_site_configuration_reviewers(tenant_id, site_id, reviewer_subject)
  WHERE status = 'active';

CREATE TABLE tenant_site_configuration_reviewer_events (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 160),
  assignment_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  reviewer_subject TEXT NOT NULL,
  actor_subject TEXT NOT NULL CHECK (length(trim(actor_subject)) BETWEEN 1 AND 200),
  event_type TEXT NOT NULL CHECK (event_type IN ('assigned', 'revoked')),
  evidence_ref TEXT NOT NULL CHECK (length(trim(evidence_ref)) BETWEEN 1 AND 500),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 1000),
  request_id TEXT NOT NULL CHECK (length(trim(request_id)) BETWEEN 1 AND 80),
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (assignment_id, tenant_id, site_id, reviewer_subject)
    REFERENCES tenant_site_configuration_reviewers(id, tenant_id, site_id, reviewer_subject)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id, tenant_id) REFERENCES sites(id, tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_site_configuration_reviewer_events_history
  ON tenant_site_configuration_reviewer_events(tenant_id, site_id, reviewer_subject, occurred_at);

CREATE TRIGGER site_configuration_reviewer_insert_guard
BEFORE INSERT ON tenant_site_configuration_reviewers
WHEN NEW.status <> 'active'
  OR NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.status = 'active')
  OR NOT EXISTS (SELECT 1 FROM sites s WHERE s.id = NEW.site_id AND s.tenant_id = NEW.tenant_id AND s.status = 'active')
  OR NEW.reviewer_subject = NEW.assigned_by_subject
  OR NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
    WHERE m.tenant_id = NEW.tenant_id AND m.subject = NEW.reviewer_subject AND m.status = 'active'
  )
  OR NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
    WHERE m.tenant_id = NEW.tenant_id AND m.subject = NEW.assigned_by_subject
      AND m.status = 'active' AND m.role IN ('tenant_owner', 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer assignment is not authorized');
END;

CREATE TRIGGER site_configuration_reviewer_update_guard
BEFORE UPDATE ON tenant_site_configuration_reviewers
WHEN OLD.status <> 'active' OR NEW.status <> 'revoked'
  OR NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id
  OR NEW.site_id <> OLD.site_id OR NEW.reviewer_subject <> OLD.reviewer_subject
  OR NEW.assigned_by_subject <> OLD.assigned_by_subject
  OR NEW.evidence_ref <> OLD.evidence_ref OR NEW.created_at <> OLD.created_at
  OR NOT EXISTS (
    SELECT 1 FROM tenant_site_configuration_reviewer_events e
    WHERE e.assignment_id = OLD.id AND e.tenant_id = OLD.tenant_id
      AND e.site_id = OLD.site_id AND e.reviewer_subject = OLD.reviewer_subject
      AND e.event_type = 'revoked'
      AND e.rowid = (SELECT MAX(e2.rowid) FROM tenant_site_configuration_reviewer_events e2
        WHERE e2.assignment_id = OLD.id)
  )
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer assignment permits revocation only');
END;

CREATE TRIGGER site_configuration_reviewer_delete_guard
BEFORE DELETE ON tenant_site_configuration_reviewers
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer assignments cannot be deleted');
END;

CREATE TRIGGER site_configuration_reviewer_event_insert_guard
BEFORE INSERT ON tenant_site_configuration_reviewer_events
WHEN NOT EXISTS (
  SELECT 1 FROM tenants t JOIN sites s ON s.tenant_id = t.id
  WHERE t.id = NEW.tenant_id AND t.status = 'active'
    AND s.id = NEW.site_id AND s.status = 'active'
)
  OR NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
    WHERE m.tenant_id = NEW.tenant_id AND m.subject = NEW.actor_subject
      AND m.status = 'active' AND m.role IN ('tenant_owner', 'tenant_admin')
  )
  OR NOT EXISTS (
    SELECT 1 FROM tenant_site_configuration_reviewers r
    WHERE r.id = NEW.assignment_id AND r.tenant_id = NEW.tenant_id
      AND r.site_id = NEW.site_id AND r.reviewer_subject = NEW.reviewer_subject
      AND r.status = 'active'
      AND ((NEW.event_type = 'assigned' AND r.assigned_by_subject = NEW.actor_subject
            AND NOT EXISTS (SELECT 1 FROM tenant_site_configuration_reviewer_events e WHERE e.assignment_id = r.id))
        OR (NEW.event_type = 'revoked'
            AND (SELECT e.event_type FROM tenant_site_configuration_reviewer_events e
                 WHERE e.assignment_id = r.id ORDER BY e.rowid DESC LIMIT 1) = 'assigned'))
  )
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer event transition is not authorized');
END;

CREATE TRIGGER site_configuration_reviewer_event_rowid_guard
AFTER INSERT ON tenant_site_configuration_reviewer_events
WHEN NEW.rowid <> COALESCE(
  (SELECT MAX(rowid) FROM tenant_site_configuration_reviewer_events WHERE rowid <> NEW.rowid), 0
) + 1
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer event rowid must be monotonic');
END;

CREATE TRIGGER site_configuration_reviewer_event_update_guard
BEFORE UPDATE ON tenant_site_configuration_reviewer_events
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer events are immutable');
END;

CREATE TRIGGER site_configuration_reviewer_event_delete_guard
BEFORE DELETE ON tenant_site_configuration_reviewer_events
BEGIN
  SELECT RAISE(ABORT, 'configuration reviewer events cannot be deleted');
END;

-- The database independently rejects approvals/rejections unless the actor is
-- an active, assigned reviewer with site-read access and is not the submitter.
CREATE TRIGGER site_configuration_review_independent_reviewer_guard
BEFORE INSERT ON tenant_site_configuration_events
WHEN NEW.event_type IN ('approved_for_review', 'rejected')
  AND (
    NOT EXISTS (
      SELECT 1 FROM tenants t
      JOIN sites s ON s.tenant_id = t.id
      WHERE t.id = NEW.tenant_id AND t.status = 'active'
        AND s.id = NEW.site_id AND s.status = 'active'
    )
    OR NEW.actor_subject = (SELECT c.created_by_subject FROM tenant_site_configurations c
                         WHERE c.id = NEW.configuration_id AND c.tenant_id = NEW.tenant_id
                           AND c.site_id = NEW.site_id)
    OR NOT EXISTS (
      SELECT 1 FROM tenant_site_configuration_reviewers r
      JOIN tenant_memberships m ON m.tenant_id = r.tenant_id
        AND m.subject = r.reviewer_subject AND m.status = 'active'
      JOIN tenant_resource_grants g ON g.tenant_id = r.tenant_id
        AND g.subject = r.reviewer_subject AND g.resource_type = 'site'
        AND g.resource_id = r.site_id AND g.action = 'read'
      WHERE r.tenant_id = NEW.tenant_id AND r.site_id = NEW.site_id
        AND r.reviewer_subject = NEW.actor_subject AND r.status = 'active'
        AND EXISTS (
          SELECT 1 FROM tenant_site_configuration_reviewer_events latest
          WHERE latest.assignment_id = r.id AND latest.event_type = 'assigned'
            AND latest.rowid = (
              SELECT MAX(e.rowid) FROM tenant_site_configuration_reviewer_events e
              WHERE e.assignment_id = r.id
            )
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'configuration review requires an independent assigned reviewer');
END;
