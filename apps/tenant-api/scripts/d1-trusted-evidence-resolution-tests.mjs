import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { webcrypto, generateKeyPairSync, sign } from "node:crypto";
import tenantApi from "../src/index.mjs";
import gateway from "../../tenant-gateway/src/index.mjs";
globalThis.crypto ??= webcrypto;
import { resolveTrustedEvidence } from "../src/trusted-evidence-resolution.mjs";
import { createGovernedEvidenceClassification, recordGovernedEvidenceClassificationEvent } from "../src/governed-evidence-classification-lifecycle.mjs";

async function findSqliteFiles(root) {
  const found = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".sqlite")) found.push(path);
    }
  }
  await walk(root);
  return found;
}

const files = await findSqliteFiles("./.wrangler-d1-test");
assert.equal(files.length, 1, "expected exactly one disposable local D1 SQLite file");
const sqlite = new DatabaseSync(files[0]);
const now = new Date();
const nowIso = now.toISOString();
const iso = offset => new Date(now.getTime() + offset).toISOString();
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";

sqlite.exec(`
  INSERT INTO tenant_memberships (id,tenant_id,subject,role,status) VALUES
    ('membership-trusted-resolver-approver','tenant-http-a','ci-link-approver','tenant_owner','active'),
    ('membership-trusted-resolver-reviewer','tenant-http-a','ci-trusted-resolver-reviewer','viewer','active'),
    ('membership-classification-race-owner','tenant-http-a','ci-race-human','tenant_owner','active');

  INSERT INTO observation_reviewers
    (tenant_id,site_id,reviewer_subject,reviewer_role,status,assigned_by_subject,assignment_evidence_ref)
  VALUES ('tenant-http-a','site-http-a','ci-trusted-resolver-reviewer','measurement_reviewer',
    'active','ci-human-subject','fixture:trusted-resolver-reviewer-assignment');

  INSERT INTO observation_reviewer_events
    (id,tenant_id,site_id,reviewer_subject,reviewer_role,event_type,actor_subject,evidence_ref,request_id)
  VALUES ('trusted-resolver-reviewer-assigned','tenant-http-a','site-http-a',
    'ci-trusted-resolver-reviewer','measurement_reviewer','assigned','ci-human-subject',
    'fixture:trusted-resolver-reviewer-assignment','trusted-resolver-reviewer-assignment');

  INSERT INTO tenant_identity_link_challenges
    (id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,
     challenge_sha256,status,created_at,expires_at,consumed_at,request_id)
  VALUES
    ('challenge-trusted-resolver','https://supabase.example/auth/v1','supabase-subject-1',
     'https://nova-ci.cloudflareaccess.com','ci-human-subject',
     '${"c".repeat(64)}','consumed',${quote(nowIso)},${quote(iso(600000))},${quote(nowIso)},
     'request-trusted-challenge');

  INSERT INTO tenant_identity_link_requests
    (id,challenge_id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,
     status,tenant_id,request_id)
  VALUES
    ('identity-link-trusted-resolver','challenge-trusted-resolver',
     'https://supabase.example/auth/v1','supabase-subject-1',
     'https://nova-ci.cloudflareaccess.com','ci-human-subject',
     'pending',NULL,'request-trusted-link');

  INSERT INTO tenant_identity_link_events
    (id,link_request_id,event_type,previous_status,new_status,tenant_id,
     actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES
    ('identity-link-trusted-requested','identity-link-trusted-resolver','requested',NULL,'pending',NULL,
     'https://nova-ci.cloudflareaccess.com','ci-human-subject','CI trusted resolver identity link',
     'request-trusted-link-event');

  INSERT INTO tenant_identity_link_events
    (id,link_request_id,event_type,previous_status,new_status,tenant_id,
     actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES
    ('identity-link-trusted-approved','identity-link-trusted-resolver','approved','pending','approved','tenant-http-a',
     'https://nova-ci.cloudflareaccess.com','ci-link-approver','Independent CI owner approval',
     'request-trusted-link-approval');

  UPDATE tenant_identity_link_requests
  SET status='approved',tenant_id='tenant-http-a',
      decided_by_cloudflare_issuer='https://nova-ci.cloudflareaccess.com',
      decided_by_cloudflare_subject='ci-link-approver',
      reason='Independent CI owner approval',decided_at=${quote(nowIso)}
  WHERE id='identity-link-trusted-resolver';

  INSERT INTO tenant_identity_link_challenges
    (id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,
     challenge_sha256,status,created_at,expires_at,consumed_at,request_id)
  VALUES ('challenge-classification-reviewer','https://supabase.example/auth/v1',
    'supabase-reviewer-subject','https://nova-ci.cloudflareaccess.com',
    'ci-measurement-reviewer','${"d".repeat(64)}','consumed',${quote(nowIso)},
    ${quote(iso(600000))},${quote(nowIso)},'request-classification-reviewer-challenge');

  INSERT INTO tenant_identity_link_requests
    (id,challenge_id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,
     status,tenant_id,request_id)
  VALUES ('identity-link-classification-reviewer','challenge-classification-reviewer',
    'https://supabase.example/auth/v1','supabase-reviewer-subject',
    'https://nova-ci.cloudflareaccess.com','ci-measurement-reviewer',
    'pending',NULL,'request-classification-reviewer-link');

  INSERT INTO tenant_identity_link_events
    (id,link_request_id,event_type,previous_status,new_status,tenant_id,
     actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES ('identity-link-classification-reviewer-requested',
    'identity-link-classification-reviewer','requested',NULL,'pending',NULL,
    'https://nova-ci.cloudflareaccess.com','ci-measurement-reviewer',
    'CI reviewer identity link','request-classification-reviewer-requested');

  INSERT INTO tenant_identity_link_events
    (id,link_request_id,event_type,previous_status,new_status,tenant_id,
     actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES ('identity-link-classification-reviewer-approved',
    'identity-link-classification-reviewer','approved','pending','approved','tenant-http-a',
    'https://nova-ci.cloudflareaccess.com','ci-link-approver',
    'Independent CI owner approval','request-classification-reviewer-approved');

  UPDATE tenant_identity_link_requests
  SET status='approved',tenant_id='tenant-http-a',
      decided_by_cloudflare_issuer='https://nova-ci.cloudflareaccess.com',
      decided_by_cloudflare_subject='ci-link-approver',
      reason='Independent CI owner approval',decided_at=${quote(nowIso)}
  WHERE id='identity-link-classification-reviewer';

  INSERT INTO tenant_identity_link_challenges
    (id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,
     challenge_sha256,status,created_at,expires_at,consumed_at,request_id)
  VALUES ('challenge-classification-race-owner','https://supabase.example/auth/v1',
    'supabase-race-subject','https://nova-ci.cloudflareaccess.com','ci-race-human',
    '${"e".repeat(64)}','consumed',${quote(nowIso)},${quote(iso(600000))},
    ${quote(nowIso)},'request-classification-race-challenge');

  INSERT INTO tenant_identity_link_requests
    (id,challenge_id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,
     status,tenant_id,request_id)
  VALUES ('identity-link-classification-race-owner','challenge-classification-race-owner',
    'https://supabase.example/auth/v1','supabase-race-subject',
    'https://nova-ci.cloudflareaccess.com','ci-race-human','pending',NULL,
    'request-classification-race-link');

  INSERT INTO tenant_identity_link_events
    (id,link_request_id,event_type,previous_status,new_status,tenant_id,
     actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES ('identity-link-classification-race-requested',
    'identity-link-classification-race-owner','requested',NULL,'pending',NULL,
    'https://nova-ci.cloudflareaccess.com','ci-race-human',
    'CI race identity link','request-classification-race-requested');

  INSERT INTO tenant_identity_link_events
    (id,link_request_id,event_type,previous_status,new_status,tenant_id,
     actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES ('identity-link-classification-race-approved',
    'identity-link-classification-race-owner','approved','pending','approved','tenant-http-a',
    'https://nova-ci.cloudflareaccess.com','ci-link-approver',
    'Independent CI owner approval','request-classification-race-approved');

  UPDATE tenant_identity_link_requests
  SET status='approved',tenant_id='tenant-http-a',
      decided_by_cloudflare_issuer='https://nova-ci.cloudflareaccess.com',
      decided_by_cloudflare_subject='ci-link-approver',
      reason='Independent CI owner approval',decided_at=${quote(nowIso)}
  WHERE id='identity-link-classification-race-owner';

  INSERT INTO tenant_resource_grants
    (id,tenant_id,subject,resource_type,resource_id,action)
  VALUES ('grant-classification-race-site','tenant-http-a','ci-race-human','site','site-http-a','read');
`);

const classificationDigest = "c".repeat(64);
const classificationAudit = (id, actor, action, entity, requestId) => {
  sqlite.prepare(`INSERT INTO audit_events
    (id,tenant_id,actor_type,actor_id,action,entity_type,entity_id,occurred_at,request_id,details_json)
    VALUES (?, 'tenant-http-a', 'operator', ?, ?, 'source_capability_evidence_classification',
      ?, ?, ?, '{}')`).run(id, actor, action, entity, nowIso, requestId);
};
function createClassification(id, evidenceClass) {
  const createRequest = id + "-create-request";
  const submitRequest = id + "-submit-request";
  classificationAudit(id + "-create-audit", "ci-human-subject",
    "source_capability_evidence_classification.created", id, createRequest);
  sqlite.prepare(`INSERT INTO source_capability_evidence_classifications
    (id,tenant_id,site_id,source_id,asset_id,capability_id,capability_version,
     evidence_class,classification_sha256,created_by_subject,request_id,created_by_identity_link_id)
    VALUES (?, 'tenant-http-a', 'site-http-a', 'source-http-a', NULL,
      'capability-http-a', 1, ?, ?, 'ci-human-subject', ?, 'identity-link-trusted-resolver')`)
    .run(id, evidenceClass, classificationDigest, createRequest);
  classificationAudit(id + "-submit-audit", "ci-human-subject",
    "source_capability_evidence_classification.submitted", id, submitRequest);
  sqlite.prepare(`INSERT INTO source_capability_evidence_classification_events
    (id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,
     actor_subject,event_type,reviewed_classification_sha256,request_id,actor_identity_link_id)
    VALUES (?, ?, 'tenant-http-a', 'site-http-a', 'source-http-a',
      'capability-http-a', 1, 'ci-human-subject', 'submitted', ?, ?, 'identity-link-trusted-resolver')`)
    .run(id + "-submitted", id, classificationDigest, submitRequest);
}
function approveClassification(id) {
  const requestId = id + "-approve-request";
  classificationAudit(id + "-approve-audit", "ci-measurement-reviewer",
    "source_capability_evidence_classification.approved", id, requestId);
  sqlite.prepare(`INSERT INTO source_capability_evidence_classification_events
    (id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,
     actor_subject,event_type,reviewed_classification_sha256,request_id,actor_identity_link_id)
    VALUES (?, ?, 'tenant-http-a', 'site-http-a', 'source-http-a',
      'capability-http-a', 1, 'ci-measurement-reviewer', 'approved', ?, ?, 'identity-link-classification-reviewer')`)
    .run(id + "-approved", id, classificationDigest, requestId);
}
createClassification("classification-ci-original", "field_observation");
approveClassification("classification-ci-original");

// A creator cannot approve their own classification, even if an audit row exists.
createClassification("classification-ci-self-review", "provider_observation");
const selfReviewRequest = "classification-ci-self-review-approve-request";
classificationAudit("classification-ci-self-review-approve-audit", "ci-human-subject",
  "source_capability_evidence_classification.approved",
  "classification-ci-self-review", selfReviewRequest);
assert.throws(() => sqlite.prepare(`INSERT INTO source_capability_evidence_classification_events
  (id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,
   actor_subject,event_type,reviewed_classification_sha256,request_id,actor_identity_link_id)
  VALUES ('classification-ci-self-review-approved','classification-ci-self-review',
    'tenant-http-a','site-http-a','source-http-a','capability-http-a',1,
    'ci-human-subject','approved',?,?,'identity-link-trusted-resolver')`).run(classificationDigest, selfReviewRequest),
/independent active reviewer/);

// Revocation is terminal for one record; a replacement is a new record and fresh approval.
const revokeRequest = "classification-ci-original-revoke-request";
classificationAudit("classification-ci-original-revoke-audit", "ci-measurement-reviewer",
  "source_capability_evidence_classification.revoked",
  "classification-ci-original", revokeRequest);
sqlite.prepare(`INSERT INTO source_capability_evidence_classification_events
  (id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,
   actor_subject,event_type,reviewed_classification_sha256,reason,request_id,actor_identity_link_id)
  VALUES ('classification-ci-original-revoked','classification-ci-original',
    'tenant-http-a','site-http-a','source-http-a','capability-http-a',1,
    'ci-measurement-reviewer','revoked',?,'CI lifecycle replacement test',?,'identity-link-classification-reviewer')`)
  .run(classificationDigest, revokeRequest);
createClassification("classification-ci-replacement", "provider_observation");
approveClassification("classification-ci-replacement");

// Forward-injected rowids cannot rewrite the latest lifecycle event.
const injectedRequest = "classification-ci-rowid-injection-request";
classificationAudit("classification-ci-rowid-injection-audit", "ci-measurement-reviewer",
  "source_capability_evidence_classification.revoked",
  "classification-ci-replacement", injectedRequest);
assert.throws(() => sqlite.prepare(`INSERT INTO source_capability_evidence_classification_events
  (rowid,id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,
   actor_subject,event_type,reviewed_classification_sha256,reason,request_id,actor_identity_link_id)
  VALUES (999,'classification-ci-rowid-injected','classification-ci-replacement',
    'tenant-http-a','site-http-a','source-http-a','capability-http-a',1,
    'ci-measurement-reviewer','revoked',?,'Injected rowid must fail',?,'identity-link-classification-reviewer')`)
  .run(classificationDigest, injectedRequest),
/classification event rowid must be monotonic/);

function d1(db) {
  return {
    prepare(sql) {
      let values = [];
      return {
        sql,
        bind(...args) { values = args; return this; },
        values() { return values; },
        async all() { return { results: db.prepare(sql).all(...values) }; },
        async run() {
          const result = db.prepare(sql).run(...values);
          return { success: true, meta: { changes: Number(result.changes) } };
        },
      };
    },
    async batch(statements) {
      const results = [];
      db.exec("BEGIN");
      try {
        for (const statement of statements) {
          const result = db.prepare(statement.sql).run(...statement.values());
          results.push({ success: true, meta: { changes: Number(result.changes) } });
        }
        db.exec("COMMIT");
        return results;
      } catch (cause) {
        db.exec("ROLLBACK");
        throw cause;
      }
    },
  };
}

function seedObservation(id, observedAt, suffix) {
  sqlite.exec(`
    INSERT INTO audit_events
      (id,tenant_id,actor_type,actor_id,action,entity_type,entity_id,request_id,details_json)
    VALUES
      (${quote("audit-" + suffix)},'tenant-http-a','service','neoagro-ingestion-service',
       'observation.accepted','observation',${quote(id)},${quote("audit-request-" + suffix)},
       '{"verification_status":"unverified","fixture":"trusted-evidence-resolver"}');

    INSERT INTO observations
      (id,site_id,tenant_id,source_id,module,metric,value,unit,observed_at,
       idempotency_key,verification_status,provenance_json,quality_flags_json,
       source_capability_id,measurement_kind,acquisition_protocol,protocol_version,
       sampling_mode,sampling_interval_seconds,retention_until)
    VALUES
      (${quote(id)},'site-http-a','tenant-http-a','source-http-a','neoagro','ec',1.5,'dS/m',
       ${quote(observedAt)},${quote("trusted-resolver-" + suffix)},'unverified',
       '{"provider":"synthetic CI fixture","acquisition_method":"manual"}','[]',
       'capability-http-a','measured','manual-lab','1.0','interval',3600,
       ${quote(iso(10 * 86400000))});

    INSERT INTO observation_verification_events
      (id,tenant_id,site_id,observation_id,reviewer_subject,reviewer_role,event_type,evidence_ref,request_id)
    VALUES
      (${quote("verification-" + suffix)},'tenant-http-a','site-http-a',${quote(id)},
       'ci-trusted-resolver-reviewer','measurement_reviewer','verified',
       'fixture:trusted-resolver-verification',${quote("verification-request-" + suffix)});

    UPDATE observations SET verification_status='verified' WHERE id=${quote(id)};

    INSERT INTO tenant_resource_grants
      (id,tenant_id,subject,resource_type,resource_id,action)
    VALUES
      (${quote("grant-" + suffix)},'tenant-http-a','ci-human-subject','observation',${quote(id)},'read');
  `);
}

seedObservation("obs-trusted-resolver-valid", nowIso, "valid");
seedObservation("obs-trusted-resolver-stale", iso(-364 * 86400000), "stale");
seedObservation("obs-trusted-resolver-future", iso(240000), "future");

const diagnostics = {
  observation: sqlite.prepare("SELECT id,tenant_id,site_id,source_id,verification_status,retention_until,source_capability_id,asset_id,module,metric,unit,measurement_kind,acquisition_protocol,protocol_version,sampling_mode,sampling_interval_seconds FROM observations WHERE id='obs-trusted-resolver-valid'").get(),
  tenant: sqlite.prepare("SELECT id,status FROM tenants WHERE id='tenant-http-a'").get(),
  site: sqlite.prepare("SELECT id,tenant_id,status FROM sites WHERE id='site-http-a'").get(),
  membership: sqlite.prepare("SELECT id,subject,role,status FROM tenant_memberships WHERE tenant_id='tenant-http-a' AND subject='ci-human-subject'").get(),
  siteGrant: sqlite.prepare("SELECT id FROM tenant_resource_grants WHERE tenant_id='tenant-http-a' AND subject='ci-human-subject' AND resource_type='site' AND resource_id='site-http-a' AND action='read'").get(),
  observationGrant: sqlite.prepare("SELECT id FROM tenant_resource_grants WHERE tenant_id='tenant-http-a' AND subject='ci-human-subject' AND resource_type='observation' AND resource_id='obs-trusted-resolver-valid' AND action='read'").get(),
  identityLink: sqlite.prepare("SELECT id,status,tenant_id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject FROM tenant_identity_link_requests WHERE id='identity-link-trusted-resolver'").get(),
  source: sqlite.prepare("SELECT id,tenant_id,site_id,verification_status FROM sources WHERE id='source-http-a'").get(),
  capability: sqlite.prepare("SELECT id,status,tenant_id,site_id,source_id,asset_id,module,metric,unit,measurement_kind,acquisition_protocol,protocol_version,sampling_mode,interval_seconds,max_age_seconds,max_future_skew_seconds,allowed_quality_flags_json,evidence_ref,data_rights_ref FROM source_capabilities WHERE id='capability-http-a'").get(),
  capabilityEvent: sqlite.prepare("SELECT id,event_type FROM source_capability_events WHERE capability_id='capability-http-a' ORDER BY rowid DESC LIMIT 1").get(),
  evidence: sqlite.prepare("SELECT id,tenant_id,site_id,source_id,sha256,byte_length,effective_from,effective_to FROM source_evidence_documents WHERE id='source-evidence:ci-http-a'").get(),
  evidenceEvent: sqlite.prepare("SELECT id,event_type,reviewed_sha256 FROM source_evidence_events WHERE evidence_id='source-evidence:ci-http-a' ORDER BY rowid DESC LIMIT 1").get(),
  rights: sqlite.prepare("SELECT id,tenant_id,site_id,source_id,asset_id,supporting_evidence_id,supporting_evidence_sha256,permitted_purposes_json,effective_from,effective_to,declaration_sha256 FROM source_data_rights_declarations WHERE id='source-rights:ci-http-a'").get(),
  rightsEvent: sqlite.prepare("SELECT id,event_type,reviewed_declaration_sha256,reviewed_evidence_sha256 FROM source_data_rights_events WHERE declaration_id='source-rights:ci-http-a' ORDER BY rowid DESC LIMIT 1").get(),
  verification: sqlite.prepare("SELECT id,event_type FROM observation_verification_events WHERE observation_id='obs-trusted-resolver-valid' ORDER BY rowid DESC LIMIT 1").get(),
};
console.log("Trusted resolver D1 fixture diagnostics:", JSON.stringify(diagnostics));

const base = {
  db: d1(sqlite),
  tenantId: "tenant-http-a",
  siteId: "site-http-a",
  principalSubject: "ci-human-subject",
  requestId: "trusted-resolver-ci-request",
  supabaseIssuer: "https://supabase.example/auth/v1",
  supabaseSubject: "supabase-subject-1",
  accessIssuer: "https://nova-ci.cloudflareaccess.com",
  accessSubject: "ci-human-subject",
  now: nowIso,
  cryptoProvider: webcrypto,
  expected: { metric: "ec", unit: "dS/m", measurement_kind: "measured",
    acquisition_protocol: "manual-lab", protocol_version: "1.0" },
};

const classificationApiDb = d1(sqlite);
const createdClassification = await createGovernedEvidenceClassification({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  capabilityId: "capability-http-a", principalSubject: "ci-human-subject",
  evidenceClass: "scenario_simulation", idempotencyKey: "classification-api-create-key",
  requestId: "classification-api-create-request", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-subject-1" },
  cryptoProvider: webcrypto,
});
assert.equal(createdClassification.replayed, false);
assert.equal(createdClassification.status, "submitted");
assert.match(createdClassification.classification_sha256, /^[a-f0-9]{64}$/);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM source_capability_evidence_classifications WHERE id=?").get(createdClassification.classification_id).n, 1);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM source_capability_evidence_classification_events WHERE classification_id=? AND event_type='submitted'").get(createdClassification.classification_id).n, 1);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM source_capability_evidence_classification_create_requests WHERE classification_id=?").get(createdClassification.classification_id).n, 1);

const replayedClassification = await createGovernedEvidenceClassification({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  capabilityId: "capability-http-a", principalSubject: "ci-human-subject",
  evidenceClass: "scenario_simulation", idempotencyKey: "classification-api-create-key",
  requestId: "classification-api-create-retry", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-subject-1" },
  cryptoProvider: webcrypto,
});
assert.equal(replayedClassification.replayed, true);
assert.equal(replayedClassification.classification_id, createdClassification.classification_id);
await assert.rejects(() => createGovernedEvidenceClassification({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  capabilityId: "capability-http-a", principalSubject: "ci-human-subject",
  evidenceClass: "model_estimate", idempotencyKey: "classification-api-create-key",
  requestId: "classification-api-create-conflict", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-subject-1" },
  cryptoProvider: webcrypto,
}), /classification_idempotency_conflict/);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM source_capability_evidence_classifications WHERE capability_id='capability-http-a' AND evidence_class='scenario_simulation'").get().n, 1);

const approvedClassification = await recordGovernedEvidenceClassificationEvent({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  classificationId: createdClassification.classification_id, principalSubject: "ci-measurement-reviewer",
  eventType: "approved", idempotencyKey: "classification-api-approve-key",
  requestId: "classification-api-approve-request", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-reviewer-subject" },
  cryptoProvider: webcrypto,
});
assert.equal(approvedClassification.replayed, false);
assert.equal(approvedClassification.status, "approved");
const replayedApproval = await recordGovernedEvidenceClassificationEvent({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  classificationId: createdClassification.classification_id, principalSubject: "ci-measurement-reviewer",
  eventType: "approved", idempotencyKey: "classification-api-approve-key",
  requestId: "classification-api-approve-retry", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-reviewer-subject" },
  cryptoProvider: webcrypto,
});
assert.equal(replayedApproval.replayed, true);

// A stored idempotency response must not bypass current reviewer authority.
const reviewerSiteGrant = sqlite.prepare(
  "SELECT id,tenant_id,subject,resource_type,resource_id,action FROM tenant_resource_grants " +
  "WHERE tenant_id=? AND subject=? AND resource_type='site' AND resource_id=? AND action='read'"
).get("tenant-http-a", "ci-measurement-reviewer", "site-http-a");
assert.ok(reviewerSiteGrant, "reviewer fixture must have an exact site-read grant");
sqlite.prepare("DELETE FROM tenant_resource_grants WHERE id=?").run(reviewerSiteGrant.id);
await assert.rejects(() => recordGovernedEvidenceClassificationEvent({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  classificationId: createdClassification.classification_id, principalSubject: "ci-measurement-reviewer",
  eventType: "approved", idempotencyKey: "classification-api-approve-key",
  requestId: "classification-api-approve-after-revocation", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-reviewer-subject" },
  cryptoProvider: webcrypto,
}), /classification_review_denied/);
sqlite.prepare(
  "INSERT INTO tenant_resource_grants (id,tenant_id,subject,resource_type,resource_id,action) VALUES (?,?,?,?,?,?)"
).run(reviewerSiteGrant.id, reviewerSiteGrant.tenant_id, reviewerSiteGrant.subject,
  reviewerSiteGrant.resource_type, reviewerSiteGrant.resource_id, reviewerSiteGrant.action);

const revokedClassification = await recordGovernedEvidenceClassificationEvent({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  classificationId: createdClassification.classification_id, principalSubject: "ci-measurement-reviewer",
  eventType: "revoked", reason: "CI lifecycle terminal revocation",
  idempotencyKey: "classification-api-revoke-key",
  requestId: "classification-api-revoke-request", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-reviewer-subject" },
  cryptoProvider: webcrypto,
});
assert.equal(revokedClassification.status, "revoked");
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM source_capability_evidence_classification_events WHERE classification_id=?").get(createdClassification.classification_id).n, 3);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM source_capability_evidence_classification_event_requests WHERE classification_id=?").get(createdClassification.classification_id).n, 2);
await assert.rejects(() => recordGovernedEvidenceClassificationEvent({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  classificationId: createdClassification.classification_id, principalSubject: "ci-measurement-reviewer",
  eventType: "approved", idempotencyKey: "classification-api-reapprove-key",
  requestId: "classification-api-reapprove-request", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-reviewer-subject" },
  cryptoProvider: webcrypto,
}), /classification_lifecycle_conflict/);

// Revoking the actor's dual-identity link also blocks replay of a previously
// successful idempotent response, even when membership and site grant remain active.
const linkRevokeAt = new Date().toISOString();
sqlite.prepare(`INSERT INTO tenant_identity_link_events
  (id,link_request_id,event_type,previous_status,new_status,tenant_id,
   actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
  VALUES ('identity-link-classification-reviewer-revoked',
    'identity-link-classification-reviewer','revoked','approved','revoked','tenant-http-a',
    'https://nova-ci.cloudflareaccess.com','ci-link-approver',
    'CI identity-link revocation test','request-classification-reviewer-revoked')`).run();
sqlite.prepare(`UPDATE tenant_identity_link_requests
  SET status='revoked',decided_by_cloudflare_issuer='https://nova-ci.cloudflareaccess.com',
      decided_by_cloudflare_subject='ci-link-approver',reason='CI identity-link revocation test',
      decided_at=? WHERE id='identity-link-classification-reviewer'`).run(linkRevokeAt);
await assert.rejects(() => recordGovernedEvidenceClassificationEvent({
  db: classificationApiDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  classificationId: createdClassification.classification_id, principalSubject: "ci-measurement-reviewer",
  eventType: "approved", idempotencyKey: "classification-api-approve-key",
  requestId: "classification-api-approve-after-link-revocation", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-reviewer-subject" },
  cryptoProvider: webcrypto,
}), /classification_identity_link_required/);

// Simulate the identity link being revoked after the helper's authorization
// lookup but immediately before the atomic D1 batch. The insert trigger must
// abort the entire batch and leave neither classification nor audit residue.
const raceLinkRevokeAt = new Date().toISOString();
let raceBatchStatements = null;
let raceBatchAttempted = false;
const raceDb = {
  prepare(...args) {
    if (raceBatchAttempted && String(args[0]).includes(
      "FROM source_capability_evidence_classification_create_requests")) {
      return {
        bind() {
          return { async all() {
            // Simulate another in-flight request having committed the same
            // idempotency response before the identity link was revoked.
            return { results: [{
              request_sha256: raceBatchStatements[4].values()[6],
              response_json: raceBatchStatements[4].values()[11],
            }] };
          } };
        },
      };
    }
    return classificationApiDb.prepare(...args);
  },
  async batch(statements) {
    raceBatchStatements = statements;
    raceBatchAttempted = true;
    sqlite.prepare(`INSERT INTO tenant_identity_link_events
      (id,link_request_id,event_type,previous_status,new_status,tenant_id,
       actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id)
      VALUES ('identity-link-classification-race-revoked',
        'identity-link-classification-race-owner','revoked','approved','revoked','tenant-http-a',
        'https://nova-ci.cloudflareaccess.com','ci-link-approver',
        'CI atomic race test','request-identity-link-race-revoked')`).run();
    sqlite.prepare(`UPDATE tenant_identity_link_requests
      SET status='revoked',decided_by_cloudflare_issuer='https://nova-ci.cloudflareaccess.com',
          decided_by_cloudflare_subject='ci-link-approver',reason='CI atomic race test',
          decided_at=? WHERE id='identity-link-classification-race-owner'`).run(raceLinkRevokeAt);
    return classificationApiDb.batch(statements);
  },
};
const beforeRaceAudit = sqlite.prepare(
  "SELECT COUNT(*) AS n FROM audit_events WHERE action='source_capability_evidence_classification.created'"
).get().n;
await assert.rejects(() => createGovernedEvidenceClassification({
  db: raceDb, tenantId: "tenant-http-a", siteId: "site-http-a",
  capabilityId: "capability-http-a", principalSubject: "ci-race-human",
  evidenceClass: "model_estimate", idempotencyKey: "classification-api-race-key",
  requestId: "classification-api-race-request", cloudflareIssuer: "https://nova-ci.cloudflareaccess.com",
  supabaseIdentity: { issuer: "https://supabase.example/auth/v1", subject: "supabase-race-subject" },
  cryptoProvider: webcrypto,
}), /classification_identity_link_required/);
assert.equal(sqlite.prepare(
  "SELECT COUNT(*) AS n FROM source_capability_evidence_classifications WHERE capability_id='capability-http-a' AND evidence_class='model_estimate'"
).get().n, 0);
assert.equal(sqlite.prepare(
  "SELECT COUNT(*) AS n FROM audit_events WHERE action='source_capability_evidence_classification.created'"
).get().n, beforeRaceAudit);

const valid = await resolveTrustedEvidence({ ...base, observationId: "obs-trusted-resolver-valid" });
assert.equal(valid.ok, true, JSON.stringify(valid));
assert.equal(valid.purpose, "analytics");
assert.equal(valid.tenant_id, "tenant-http-a");
assert.equal(valid.observation_id, "obs-trusted-resolver-valid");
assert.equal(valid.evidence_document_id, "source-evidence:ci-http-a");
assert.equal(valid.rights_declaration_id, "source-rights:ci-http-a");
assert.equal(valid.evidence_classification_id, "classification-ci-replacement");
assert.equal(valid.evidence_class, "provider_observation");
assert.equal(valid.evidence_classification_capability_version, 1);
assert.equal(valid.evidence_classification_event_id, "classification-ci-replacement-approved");
assert.equal("document_bytes" in valid, false);

const stale = await resolveTrustedEvidence({ ...base, now: iso(2 * 86400000), requestId: "trusted-resolver-stale", observationId: "obs-trusted-resolver-stale" });
assert.deepEqual(stale, { ok: false, reason: "evidence_not_current" });

const future = await resolveTrustedEvidence({ ...base, now: iso(-120000), requestId: "trusted-resolver-future", observationId: "obs-trusted-resolver-future" });
assert.deepEqual(future, { ok: false, reason: "evidence_not_current" });

// Full authenticated path: public gateway -> signed private Service Binding ->
// tenant Worker -> the same ordered disposable D1 SQLite database.
const httpReviewer = "ci-http-reviewer";
const httpSupabaseReviewer = "supabase-http-reviewer";
sqlite.prepare("INSERT INTO tenant_memberships (id,tenant_id,subject,role,status) VALUES (?,?,?,?,?)")
  .run("membership-classification-http-reviewer","tenant-http-a",httpReviewer,"viewer","active");
sqlite.prepare("INSERT INTO tenant_resource_grants (id,tenant_id,subject,resource_type,resource_id,action) VALUES (?,?,?,?,?,?)")
  .run("grant-classification-http-reviewer-site","tenant-http-a",httpReviewer,"site","site-http-a","read");
sqlite.prepare("INSERT INTO tenant_source_reviewers (tenant_id,site_id,reviewer_subject,status,assigned_by_subject,evidence_ref) VALUES (?,?,?,'active',?,?)")
  .run("tenant-http-a","site-http-a",httpReviewer,"ci-human-subject","fixture:http-reviewer-assignment");

const reviewerChallenge = "challenge-classification-http-reviewer";
const reviewerLink = "identity-link-classification-http-reviewer";
sqlite.prepare("INSERT INTO tenant_identity_link_challenges (id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,challenge_sha256,status,created_at,expires_at,consumed_at,request_id) VALUES (?,?,?,?,?,?,'consumed',?,?,?,?)")
  .run(reviewerChallenge,"https://supabase.example/auth/v1",httpSupabaseReviewer,"https://nova-ci.cloudflareaccess.com",httpReviewer,"b".repeat(64),nowIso,iso(600000),nowIso,"request-http-reviewer-challenge");
sqlite.prepare("INSERT INTO tenant_identity_link_requests (id,challenge_id,supabase_issuer,supabase_subject,cloudflare_issuer,cloudflare_subject,status,tenant_id,request_id) VALUES (?,?,?,?,?,?,'pending',NULL,?)")
  .run(reviewerLink,reviewerChallenge,"https://supabase.example/auth/v1",httpSupabaseReviewer,"https://nova-ci.cloudflareaccess.com",httpReviewer,"request-http-reviewer-link");
sqlite.prepare("INSERT INTO tenant_identity_link_events (id,link_request_id,event_type,previous_status,new_status,tenant_id,actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id) VALUES (?,?, 'requested',NULL,'pending',NULL,?,?,?,?)")
  .run("http-reviewer-link-requested",reviewerLink,"https://nova-ci.cloudflareaccess.com",httpReviewer,"HTTP integration reviewer fixture","request-http-reviewer-requested");
sqlite.prepare("INSERT INTO tenant_identity_link_events (id,link_request_id,event_type,previous_status,new_status,tenant_id,actor_cloudflare_issuer,actor_cloudflare_subject,reason,request_id) VALUES (?,?, 'approved','pending','approved',?,?,?, ?,?)")
  .run("http-reviewer-link-approved",reviewerLink,"tenant-http-a","https://nova-ci.cloudflareaccess.com","ci-link-approver","HTTP integration reviewer fixture","request-http-reviewer-approved");
sqlite.prepare("UPDATE tenant_identity_link_requests SET status='approved',tenant_id=?,decided_by_cloudflare_issuer=?,decided_by_cloudflare_subject=?,reason=?,decided_at=? WHERE id=?")
  .run("tenant-http-a","https://nova-ci.cloudflareaccess.com","ci-link-approver","HTTP integration reviewer fixture",nowIso,reviewerLink);

const accessKeys = generateKeyPairSync("rsa",{modulusLength:2048});
const supabaseKeys = generateKeyPairSync("rsa",{modulusLength:2048});
const accessKid = "nova-ci-http-access";
const supabaseKid = "nova-ci-http-supabase";
const accessJwk = {...accessKeys.publicKey.export({format:"jwk"}),kid:accessKid,use:"sig",alg:"RS256",key_ops:["verify"]};
const supabaseJwk = {...supabaseKeys.publicKey.export({format:"jwk"}),kid:supabaseKid,use:"sig",alg:"RS256",key_ops:["verify"]};
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const issueJwt = (privateKey,kid,claims) => {
  const input=encode({alg:"RS256",typ:"JWT",kid})+"."+encode(claims);
  return input+"."+sign("RSA-SHA256",Buffer.from(input),privateKey).toString("base64url");
};
const httpNow = Math.floor(Date.now()/1000);
const accessIssuer = "https://nova-ci.cloudflareaccess.com";
const accessAudience = "nova-ci-tenant-api";
const supabaseIssuer = "https://supabase.example/auth/v1";
const accessToken = subject => issueJwt(accessKeys.privateKey,accessKid,{iss:accessIssuer,aud:[accessAudience],sub:subject,iat:httpNow-5,exp:httpNow+300});
const supabaseToken = subject => issueJwt(supabaseKeys.privateKey,supabaseKid,{iss:supabaseIssuer,aud:"authenticated",sub:subject,role:"authenticated",iat:httpNow-5,exp:httpNow+300});
const originalFetch = globalThis.fetch;
globalThis.fetch = async input => {
  const url=String(input);
  if(url===accessIssuer+"/cdn-cgi/access/certs") return new Response(JSON.stringify({keys:[accessJwk]}),{status:200});
  if(url===supabaseIssuer+"/.well-known/jwks.json") return new Response(JSON.stringify({keys:[supabaseJwk]}),{status:200});
  throw new Error("unexpected network request in local authenticated integration: "+url);
};
try {
  const apiEnv={ACCESS_ISSUER:accessIssuer,ACCESS_AUDIENCE:accessAudience,
    INTERNAL_AUTH_SECRET:"test-only-internal-secret-with-32-bytes-minimum",
    SUPABASE_AUTH_ISSUER:supabaseIssuer,SUPABASE_AUTH_AUDIENCE:"authenticated",DB:d1(sqlite)};
  const gatewayEnv={ACCESS_ISSUER:accessIssuer,ACCESS_AUDIENCE:accessAudience,
    INTERNAL_AUTH_SECRET:apiEnv.INTERNAL_AUTH_SECRET,
    TENANT_API:{fetch:request=>tenantApi.fetch(request,apiEnv)}};
  const send=async(subject,supabaseSubject,path,body,key)=>{
    const response=await gateway.fetch(new Request("https://nova-ci-gateway.example"+path,{
      method:"POST",headers:{"Cf-Access-Jwt-Assertion":accessToken(subject),
        Authorization:"Bearer "+supabaseToken(supabaseSubject),"Idempotency-Key":key,
        "Content-Type":"application/json",Cookie:"must-not-cross-private-service-binding=session"},
      body:JSON.stringify(body)}),gatewayEnv);
    return {response,body:await response.json()};
  };
  const createPath="/api/v1/tenants/tenant-http-a/sites/site-http-a/source-capabilities/capability-http-a/evidence-classification";
  const ownerSubject="ci-human-subject", ownerSupabase="supabase-subject-1";
  const createOne=await send(ownerSubject,ownerSupabase,createPath,{evidence_class:"field_observation"},"http-classification-create-one");
  assert.equal(createOne.response.status,201,JSON.stringify(createOne.body));
  assert.equal(createOne.body.data.status,"submitted");
  assert.equal(createOne.body.replayed,false);
  const classificationOne=createOne.body.data.classification_id;
  const createReplay=await send(ownerSubject,ownerSupabase,createPath,{evidence_class:"field_observation"},"http-classification-create-one");
  assert.equal(createReplay.response.status,200,JSON.stringify(createReplay.body));
  assert.equal(createReplay.body.replayed,true);
  assert.equal(createReplay.body.data.classification_id,classificationOne);
  const createConflict=await send(ownerSubject,ownerSupabase,createPath,{evidence_class:"model_estimate"},"http-classification-create-one");
  assert.equal(createConflict.response.status,409,JSON.stringify(createConflict.body));
  const actionPath=(id,action)=>"/api/v1/tenants/tenant-http-a/sites/site-http-a/source-evidence-classifications/"+id+"/"+action;
  const approveOne=await send(httpReviewer,httpSupabaseReviewer,actionPath(classificationOne,"approve"),{},"http-classification-approve-one");
  assert.equal(approveOne.response.status,201,JSON.stringify(approveOne.body));
  assert.equal(approveOne.body.data.event_type,"approved");
  const approveReplay=await send(httpReviewer,httpSupabaseReviewer,actionPath(classificationOne,"approve"),{},"http-classification-approve-one");
  assert.equal(approveReplay.response.status,200,JSON.stringify(approveReplay.body));
  assert.equal(approveReplay.body.replayed,true);
  const createTwo=await send(ownerSubject,ownerSupabase,createPath,{evidence_class:"provider_observation"},"http-classification-create-two");
  assert.equal(createTwo.response.status,201,JSON.stringify(createTwo.body));
  const reject=await send(httpReviewer,httpSupabaseReviewer,actionPath(createTwo.body.data.classification_id,"reject"),{reason:"HTTP integration rejection"},"http-classification-reject-two");
  assert.equal(reject.response.status,201,JSON.stringify(reject.body));
  assert.equal(reject.body.data.event_type,"rejected");
  const createThree=await send(ownerSubject,ownerSupabase,createPath,{evidence_class:"satellite_derived"},"http-classification-create-three");
  assert.equal(createThree.response.status,201,JSON.stringify(createThree.body));
  const approveThree=await send(httpReviewer,httpSupabaseReviewer,actionPath(createThree.body.data.classification_id,"approve"),{},"http-classification-approve-three");
  assert.equal(approveThree.response.status,201,JSON.stringify(approveThree.body));
  const revoke=await send(httpReviewer,httpSupabaseReviewer,actionPath(createThree.body.data.classification_id,"revoke"),{reason:"HTTP integration terminal revocation"},"http-classification-revoke-three");
  assert.equal(revoke.response.status,201,JSON.stringify(revoke.body));
  assert.equal(revoke.body.data.event_type,"revoked");
  const revokeReplay=await send(httpReviewer,httpSupabaseReviewer,actionPath(createThree.body.data.classification_id,"revoke"),{reason:"HTTP integration terminal revocation"},"http-classification-revoke-three");
  assert.equal(revokeReplay.response.status,200,JSON.stringify(revokeReplay.body));
  assert.equal(revokeReplay.body.replayed,true);
  // Check each entity separately so extra replay rows cannot mask a missing action.
  const actions = sqlite.prepare(
    "SELECT action FROM audit_events WHERE entity_type='source_capability_evidence_classification' AND entity_id=?"
  );
  const events = sqlite.prepare(
    "SELECT event_type FROM source_capability_evidence_classification_events WHERE classification_id=?"
  );
  const expected = [
    [classificationOne, ["submitted", "approved"]],
    [createTwo.body.data.classification_id, ["submitted", "rejected"]],
    [createThree.body.data.classification_id, ["submitted", "approved", "revoked"]],
  ];
  assert.equal(new Set(expected.map(([id]) => id)).size, 3);
  for (const [id, lifecycle] of expected) {
    const audit = ["created", ...lifecycle].map(action => "source_capability_evidence_classification." + action);
    assert.deepEqual(actions.all(id).map(row => row.action).sort(), audit.sort(), "unexpected classification audit actions");
    assert.deepEqual(events.all(id).map(row => row.event_type).sort(), [...lifecycle].sort(), "unexpected classification events");
  }
  console.log("Authenticated gateway -> private tenant Worker -> disposable D1 lifecycle passed: create, exact replay, changed-payload conflict, approve/replay, reject, approve/revoke/replay, with persisted audit and event counts.");
} finally {
  globalThis.fetch=originalFetch;
}

console.log("Trusted evidence resolver executed against the ordered disposable local-D1 SQLite database: exact identity link, membership, site/observation grants, latest verification, approved capability, verified evidence digest, analytics rights, retention and freshness checks passed.");
sqlite.close();
