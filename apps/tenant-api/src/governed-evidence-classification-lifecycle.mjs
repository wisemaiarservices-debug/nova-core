import { canonicalizeConfiguration, sha256Hex, equalDigest } from "./configuration-write-contract.mjs";

const EVIDENCE_CLASSES = new Set([
  "field_observation", "provider_observation", "satellite_derived", "reanalysis",
  "gridded_model_product", "model_estimate", "scenario_simulation",
]);

function validId(value, max = 160) {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}
function validSubject(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}
function rows(result, code) {
  if (!result || !Array.isArray(result.results)) throw new Error(code);
  return result.results;
}
async function one(statement, code) {
  const found = rows(await statement.all(), code);
  return found.length === 1 ? found[0] : null;
}
function requireDb(db) {
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new Error("classification_storage_unavailable");
  }
}
function replay(prior, digest) {
  if (!prior) return null;
  if (!equalDigest(prior.request_sha256, digest)) throw new Error("classification_idempotency_conflict");
  if (typeof prior.response_json !== "string") throw new Error("classification_idempotency_corrupt");
  try { return Object.freeze({ replayed: true, ...JSON.parse(prior.response_json) }); }
  catch { throw new Error("classification_idempotency_corrupt"); }
}
function assertBatch(result, expected, code) {
  if (!Array.isArray(result) || result.length !== expected ||
      result.some(item => !item || item.success === false || !item.meta || item.meta.changes !== 1)) {
    throw new Error(code);
  }
}
async function digestFor(value, cryptoProvider) {
  return sha256Hex(canonicalizeConfiguration(value).canonicalJson, cryptoProvider);
}
async function requireApprovedIdentityLink(db, tenantId, principalSubject, cloudflareIssuer, supabaseIdentity) {
  if (!validSubject(principalSubject) || typeof cloudflareIssuer !== "string" ||
      !cloudflareIssuer || !supabaseIdentity || typeof supabaseIdentity.issuer !== "string" ||
      typeof supabaseIdentity.subject !== "string" || !supabaseIdentity.issuer ||
      !validSubject(supabaseIdentity.subject)) {
    throw new Error("classification_identity_link_required");
  }
  const link = await one(db.prepare(
    "SELECT id FROM tenant_identity_link_requests WHERE tenant_id=? AND status='approved' " +
    "AND supabase_issuer=? AND supabase_subject=? AND cloudflare_issuer=? AND cloudflare_subject=? LIMIT 2"
  ).bind(tenantId, supabaseIdentity.issuer, supabaseIdentity.subject, cloudflareIssuer, principalSubject),
  "classification_storage_unavailable");
  if (!link || !validId(link.id)) throw new Error("classification_identity_link_required");
  return link.id;
}

async function requireCreator(db, tenantId, siteId, actor) {
  const membership = await one(db.prepare(
    "SELECT m.role FROM tenant_memberships m JOIN tenants t ON t.id=m.tenant_id " +
    "JOIN sites s ON s.tenant_id=m.tenant_id AND s.id=? " +
    "WHERE m.tenant_id=? AND m.subject=? AND m.status='active' AND t.status='active' AND s.status='active' " +
    "AND m.role IN ('tenant_owner','tenant_admin') LIMIT 2"
  ).bind(siteId, tenantId, actor), "classification_storage_unavailable");
  const grant = await one(db.prepare(
    "SELECT 1 AS allowed FROM tenant_resource_grants WHERE tenant_id=? AND subject=? " +
    "AND resource_type='site' AND resource_id=? AND action='read' LIMIT 2"
  ).bind(tenantId, actor, siteId), "classification_storage_unavailable");
  if (!membership || !grant) throw new Error("classification_authorization_denied");
}
async function requireReviewer(db, tenantId, siteId, actor) {
  const membership = await one(db.prepare(
    "SELECT m.subject FROM tenant_memberships m JOIN tenants t ON t.id=m.tenant_id " +
    "JOIN sites s ON s.tenant_id=m.tenant_id AND s.id=? " +
    "WHERE m.tenant_id=? AND m.subject=? AND m.status='active' AND t.status='active' AND s.status='active' LIMIT 2"
  ).bind(siteId, tenantId, actor), "classification_storage_unavailable");
  const grant = await one(db.prepare(
    "SELECT 1 AS allowed FROM tenant_resource_grants WHERE tenant_id=? AND subject=? " +
    "AND resource_type='site' AND resource_id=? AND action='read' LIMIT 2"
  ).bind(tenantId, actor, siteId), "classification_storage_unavailable");
  const reviewer = await one(db.prepare(
    "SELECT 1 AS allowed FROM tenant_source_reviewers WHERE tenant_id=? AND site_id=? " +
    "AND reviewer_subject=? AND status='active' LIMIT 2"
  ).bind(tenantId, siteId, actor), "classification_storage_unavailable");
  if (!membership || !grant || !reviewer) throw new Error("classification_review_denied");
}

export async function createGovernedEvidenceClassification({
  db, tenantId, siteId, capabilityId, principalSubject, evidenceClass,
  idempotencyKey, requestId, cloudflareIssuer, supabaseIdentity, cryptoProvider = globalThis.crypto,
}) {
  requireDb(db);
  if (![tenantId, siteId, capabilityId, idempotencyKey, requestId].every(value => validId(value)) ||
      !validSubject(principalSubject) || !EVIDENCE_CLASSES.has(evidenceClass)) {
    throw new Error("classification_request_invalid");
  }
  await requireCreator(db, tenantId, siteId, principalSubject);
  const identityLinkId = await requireApprovedIdentityLink(
    db, tenantId, principalSubject, cloudflareIssuer, supabaseIdentity);
  const request = {
    operation: "create", tenant_id: tenantId, site_id: siteId, capability_id: capabilityId,
    actor_subject: principalSubject, identity_link_id: identityLinkId, evidence_class: evidenceClass,
  };
  const requestDigest = await digestFor(request, cryptoProvider);
  const ledgerScope = "tenant_id=? AND site_id=? AND capability_id=? AND actor_subject=? AND idempotency_key=?";
  const ledgerValues = [tenantId, siteId, capabilityId, principalSubject, idempotencyKey];
  // Re-authorize every retry before returning a stored response. The approved
  // dual-identity link is resolved above on every attempt, including retries.
  const prior = await one(db.prepare(
    "SELECT request_sha256,response_json FROM source_capability_evidence_classification_create_requests WHERE " +
    ledgerScope + " LIMIT 2"
  ).bind(...ledgerValues), "classification_storage_unavailable");
  const recovered = replay(prior, requestDigest);
  if (recovered) return recovered;
  const capability = await one(db.prepare(
    "SELECT c.id,c.tenant_id,c.site_id,c.source_id,c.asset_id,c.version,c.status,src.verification_status " +
    "FROM source_capabilities c JOIN sources src ON src.id=c.source_id AND src.tenant_id=c.tenant_id " +
    "AND src.site_id=c.site_id WHERE c.id=? AND c.tenant_id=? AND c.site_id=? LIMIT 2"
  ).bind(capabilityId, tenantId, siteId), "classification_storage_unavailable");
  if (!capability || capability.status !== "approved" || capability.verification_status !== "verified" ||
      !Number.isInteger(capability.version) || capability.version < 1 || capability.version > 1000000) {
    throw new Error("classification_capability_not_eligible");
  }
  const latestCapabilityEvent = await one(db.prepare(
    "SELECT event_type FROM source_capability_events WHERE capability_id=? ORDER BY rowid DESC LIMIT 1"
  ).bind(capabilityId), "classification_storage_unavailable");
  if (!latestCapabilityEvent || latestCapabilityEvent.event_type !== "approved") {
    throw new Error("classification_capability_not_eligible");
  }
  const canonical = canonicalizeConfiguration({
    schema: "nova.evidence-classification.v1",
    tenant_id: tenantId, site_id: siteId, source_id: capability.source_id,
    asset_id: capability.asset_id ?? null, capability_id: capability.id,
    capability_version: capability.version, evidence_class: evidenceClass,
  });
  const classificationDigest = await sha256Hex(canonical.canonicalJson, cryptoProvider);
  const classificationId = cryptoProvider.randomUUID();
  const eventId = cryptoProvider.randomUUID();
  const classificationRequestId = cryptoProvider.randomUUID();
  const auditCreatedId = cryptoProvider.randomUUID();
  const auditSubmittedId = cryptoProvider.randomUUID();
  const ledgerId = cryptoProvider.randomUUID();
  const now = new Date().toISOString();
  const response = {
    classification_id: classificationId, event_id: eventId, event_type: "submitted",
    evidence_class: evidenceClass, capability_id: capabilityId,
    capability_version: capability.version, classification_sha256: classificationDigest,
    status: "submitted", actor_subject: principalSubject, request_id: requestId, occurred_at: now,
  };
  const statements = [
    db.prepare(
      "INSERT INTO audit_events (id,tenant_id,actor_type,actor_id,action,entity_type,entity_id,occurred_at,request_id,details_json) " +
      "VALUES (?,?,'operator',?,'source_capability_evidence_classification.created','source_capability_evidence_classification',?,?,?,?)"
    ).bind(auditCreatedId, tenantId, principalSubject, classificationId, now, classificationRequestId,
      JSON.stringify({ capability_id: capabilityId, request_sha256: requestDigest })),
    db.prepare(
      "INSERT INTO source_capability_evidence_classifications " +
      "(id,tenant_id,site_id,source_id,asset_id,capability_id,capability_version,evidence_class,classification_sha256,created_by_subject,request_id,created_by_identity_link_id) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(classificationId, tenantId, siteId, capability.source_id, capability.asset_id ?? null,
      capabilityId, capability.version, evidenceClass, classificationDigest, principalSubject, classificationRequestId, identityLinkId),
    db.prepare(
      "INSERT INTO audit_events (id,tenant_id,actor_type,actor_id,action,entity_type,entity_id,occurred_at,request_id,details_json) " +
      "VALUES (?,?,'operator',?,'source_capability_evidence_classification.submitted','source_capability_evidence_classification',?,?,?,?)"
    ).bind(auditSubmittedId, tenantId, principalSubject, classificationId, now, requestId,
      JSON.stringify({ classification_sha256: classificationDigest, request_sha256: requestDigest })),
    db.prepare(
      "INSERT INTO source_capability_evidence_classification_events " +
      "(id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,actor_subject,event_type,reviewed_classification_sha256,reason,request_id,actor_identity_link_id) " +
      "VALUES (?,?,?,?,?,?,?,?,'submitted',?,NULL,?,?)"
    ).bind(eventId, classificationId, tenantId, siteId, capability.source_id, capabilityId,
      capability.version, principalSubject, classificationDigest, requestId, identityLinkId),
    db.prepare(
      "INSERT INTO source_capability_evidence_classification_create_requests " +
      "(id,tenant_id,site_id,capability_id,actor_subject,idempotency_key,request_sha256,classification_id,event_id,classification_request_id,event_request_id,response_json) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(ledgerId, tenantId, siteId, capabilityId, principalSubject, idempotencyKey,
      requestDigest, classificationId, eventId, classificationRequestId, requestId, JSON.stringify(response)),
  ];
  try {
    assertBatch(await db.batch(statements), 5, "classification_atomic_write_failed");
  } catch (cause) {
    // A concurrent idempotent success must not be replayed if authority was
    // revoked after this attempt's preflight but before its failed batch.
    await requireCreator(db, tenantId, siteId, principalSubject);
    const currentIdentityLinkId = await requireApprovedIdentityLink(
      db, tenantId, principalSubject, cloudflareIssuer, supabaseIdentity);
    if (currentIdentityLinkId !== identityLinkId)
      throw new Error("classification_identity_link_changed");
    const raced = await one(db.prepare(
      "SELECT request_sha256,response_json FROM source_capability_evidence_classification_create_requests WHERE " +
      ledgerScope + " LIMIT 2"
    ).bind(...ledgerValues), "classification_storage_unavailable");
    const replayed = replay(raced, requestDigest);
    if (replayed) return replayed;
    throw cause;
  }
  const stored = await one(db.prepare(
    "SELECT request_sha256,response_json FROM source_capability_evidence_classification_create_requests WHERE " +
    ledgerScope + " LIMIT 2"
  ).bind(...ledgerValues), "classification_storage_unavailable");
  const completed = replay(stored, requestDigest);
  if (!completed) throw new Error("classification_write_result_unavailable");
  return Object.freeze({ replayed: false, ...JSON.parse(stored.response_json) });
}

export async function recordGovernedEvidenceClassificationEvent({
  db, tenantId, siteId, classificationId, principalSubject, eventType, reason = null,
  idempotencyKey, requestId, cloudflareIssuer, supabaseIdentity, cryptoProvider = globalThis.crypto,
}) {
  requireDb(db);
  if (![tenantId, siteId, classificationId, idempotencyKey, requestId].every(value => validId(value)) ||
      !validSubject(principalSubject) || !["approved", "rejected", "revoked"].includes(eventType) ||
      (eventType === "approved" ? reason !== null :
        typeof reason !== "string" || reason.length < 1 || reason.length > 2000 ||
        reason.trim() !== reason || /[\u0000-\u001f\u007f]/.test(reason))) {
    throw new Error("classification_event_request_invalid");
  }
  await requireReviewer(db, tenantId, siteId, principalSubject);
  const identityLinkId = await requireApprovedIdentityLink(
    db, tenantId, principalSubject, cloudflareIssuer, supabaseIdentity);
  const request = {
    operation: eventType, tenant_id: tenantId, site_id: siteId,
    classification_id: classificationId, actor_subject: principalSubject,
    identity_link_id: identityLinkId, reason,
  };
  const requestDigest = await digestFor(request, cryptoProvider);
  const scope = "tenant_id=? AND site_id=? AND classification_id=? AND actor_subject=? AND idempotency_key=?";
  const values = [tenantId, siteId, classificationId, principalSubject, idempotencyKey];
  const classification = await one(db.prepare(
    "SELECT id,tenant_id,site_id,source_id,capability_id,capability_version,classification_sha256,created_by_subject " +
    "FROM source_capability_evidence_classifications WHERE id=? AND tenant_id=? AND site_id=? LIMIT 2"
  ).bind(classificationId, tenantId, siteId), "classification_storage_unavailable");
  if (!classification) throw new Error("classification_not_found");
  if (classification.created_by_subject === principalSubject) throw new Error("classification_independent_review_required");
  // A replay must still satisfy current reviewer authority and independence.
  await requireReviewer(db, tenantId, siteId, principalSubject);
  const prior = await one(db.prepare(
    "SELECT request_sha256,response_json FROM source_capability_evidence_classification_event_requests WHERE " +
    scope + " LIMIT 2"
  ).bind(...values), "classification_storage_unavailable");
  const recovered = replay(prior, requestDigest);
  if (recovered) return recovered;
  const latest = await one(db.prepare(
    "SELECT event_type FROM source_capability_evidence_classification_events WHERE classification_id=? ORDER BY rowid DESC LIMIT 1"
  ).bind(classificationId), "classification_storage_unavailable");
  const expected = eventType === "revoked" ? "approved" : "submitted";
  if (!latest || latest.event_type !== expected) throw new Error("classification_lifecycle_conflict");

  const eventId = cryptoProvider.randomUUID();
  const auditId = cryptoProvider.randomUUID();
  const ledgerId = cryptoProvider.randomUUID();
  const now = new Date().toISOString();
  const response = {
    classification_id: classificationId, event_id: eventId, event_type: eventType,
    status: eventType, actor_subject: principalSubject, request_id: requestId, occurred_at: now,
  };
  const statements = [
    db.prepare(
      "INSERT INTO audit_events (id,tenant_id,actor_type,actor_id,action,entity_type,entity_id,occurred_at,request_id,details_json) " +
      "VALUES (?,?,'operator',?,?,?,?,?,?,?)"
    ).bind(auditId, tenantId, principalSubject,
      "source_capability_evidence_classification." + eventType,
      "source_capability_evidence_classification", classificationId, now, requestId,
      JSON.stringify({ classification_sha256: classification.classification_sha256, request_sha256: requestDigest })),
    db.prepare(
      "INSERT INTO source_capability_evidence_classification_events " +
      "(id,classification_id,tenant_id,site_id,source_id,capability_id,capability_version,actor_subject,event_type,reviewed_classification_sha256,reason,request_id,actor_identity_link_id) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(eventId, classificationId, tenantId, siteId, classification.source_id,
      classification.capability_id, classification.capability_version, principalSubject,
      eventType, classification.classification_sha256, reason, requestId, identityLinkId),
    db.prepare(
      "INSERT INTO source_capability_evidence_classification_event_requests " +
      "(id,tenant_id,site_id,classification_id,actor_subject,event_type,idempotency_key,request_sha256,event_id,request_id,response_json) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(ledgerId, tenantId, siteId, classificationId, principalSubject, eventType,
      idempotencyKey, requestDigest, eventId, requestId, JSON.stringify(response)),
  ];
  try {
    assertBatch(await db.batch(statements), 3, "classification_atomic_write_failed");
  } catch (cause) {
    // Recheck reviewer authority and the exact dual-identity mapping before
    // recovering a concurrent idempotent response after a failed batch.
    const currentClassification = await one(db.prepare(
      "SELECT created_by_subject FROM source_capability_evidence_classifications WHERE id=? AND tenant_id=? AND site_id=? LIMIT 2"
    ).bind(classificationId, tenantId, siteId), "classification_storage_unavailable");
    if (!currentClassification || currentClassification.created_by_subject === principalSubject)
      throw new Error("classification_review_denied");
    await requireReviewer(db, tenantId, siteId, principalSubject);
    const currentIdentityLinkId = await requireApprovedIdentityLink(
      db, tenantId, principalSubject, cloudflareIssuer, supabaseIdentity);
    if (currentIdentityLinkId !== identityLinkId)
      throw new Error("classification_identity_link_changed");
    const raced = await one(db.prepare(
      "SELECT request_sha256,response_json FROM source_capability_evidence_classification_event_requests WHERE " +
      scope + " LIMIT 2"
    ).bind(...values), "classification_storage_unavailable");
    const replayed = replay(raced, requestDigest);
    if (replayed) return replayed;
    throw cause;
  }
  const stored = await one(db.prepare(
    "SELECT request_sha256,response_json FROM source_capability_evidence_classification_event_requests WHERE " +
    scope + " LIMIT 2"
  ).bind(...values), "classification_storage_unavailable");
  const completed = replay(stored, requestDigest);
  if (!completed) throw new Error("classification_write_result_unavailable");
  return Object.freeze({ replayed: false, ...JSON.parse(stored.response_json) });
}
