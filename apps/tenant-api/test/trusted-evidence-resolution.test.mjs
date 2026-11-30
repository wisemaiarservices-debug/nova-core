import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { resolveTrustedEvidence } from "../src/trusted-evidence-resolution.mjs";

const now = "2026-11-29T12:00:00.000Z";
const pdf = new TextEncoder().encode("%PDF-1.7\nfixture");
const digest = async bytes => Array.from(new Uint8Array(
  await webcrypto.subtle.digest("SHA-256", bytes)),
byte => byte.toString(16).padStart(2, "0")).join("");

function fixture(overrides = {}) {
  return {
    observation_id: "observation-1",
    tenant_id: "tenant-1",
    site_id: "site-1",
    source_id: "source-1",
    capability_id: "capability-1",
    evidence_document_id: "source-evidence:doc-1",
    evidence_sha256: null,
    evidence_reviewed_sha256: null,
    supporting_evidence_sha256: null,
    reviewed_evidence_sha256: null,
    rights_declaration_id: "source-rights:rights-1",
    declaration_sha256: "b".repeat(64),
    reviewed_declaration_sha256: "b".repeat(64),
    permitted_purposes_json: '["analytics","measurement_ingestion","storage"]',
    restrictions_json: "[]",
    rights_effective_from: "2026-01-01T00:00:00Z",
    rights_effective_to: null,
    evidence_effective_from: null,
    evidence_effective_to: null,
    document_bytes: pdf,
    byte_length: pdf.byteLength,
    metric: "soil_moisture",
    value: 0.24,
    unit: "m3/m3",
    observed_at: "2026-11-29T11:30:00Z",
    ingested_at: "2026-11-29T11:31:00Z",
    max_age_seconds: 86400,
    max_future_skew_seconds: 300,
    verification_status: "verified",
    retention_until: "2027-11-29T00:00:00Z",
    quality_flags_json: "[]",
    source_capability_id: "capability-1",
    measurement_kind: "measured",
    acquisition_protocol: "manual-lab",
    protocol_version: "1.0",
    sampling_mode: "interval",
    sampling_interval_seconds: 3600,
    calibration_required: 0,
    capability_status: "approved",
    capability_event_id: "cap-event-1",
    capability_event_type: "approved",
    quantity_semantics: "volumetric",
    allowed_quality_flags_json: "[]",
    evidence_event_id: "evidence-event-1",
    evidence_event_type: "verified",
    rights_event_id: "rights-event-1",
    rights_event_type: "approved",
    observation_verification_event_id: "verification-event-1",
    ...overrides,
  };
}

async function validRow(overrides = {}) {
  const sha = await digest(pdf);
  return fixture({
    evidence_sha256: sha,
    evidence_reviewed_sha256: sha,
    supporting_evidence_sha256: sha,
    reviewed_evidence_sha256: sha,
    ...overrides,
  });
}

function request(db, overrides = {}) {
  return resolveTrustedEvidence({
    db,
    tenantId: "tenant-1",
    siteId: "site-1",
    observationId: "observation-1",
    principalSubject: "access-subject-1",
    requestId: "resolver-request-1",
    supabaseIssuer: "https://supabase.example",
    supabaseSubject: "supabase-subject-1",
    accessIssuer: "https://access.example",
    accessSubject: "access-subject-1",
    now,
    cryptoProvider: webcrypto,
    ...overrides,
  });
}

function dbWith(result, capture = {}) {
  return {
    prepare(sql) {
      capture.sql = sql;
      return {
        bind(...values) {
          capture.values = values;
          return this;
        },
        async all() { return result; },
      };
    },
  };
}

test("resolves only one exact-scope verified observation with current capability, evidence and analytics rights", async () => {
  const row = await validRow();
  const capture = {};
  const result = await request(dbWith({ results: [row] }, capture), {
    expected: { metric: "soil_moisture", unit: "m3/m3", measurement_kind: "measured" },
  });
  assert.equal(result.ok, true);
  assert.equal(result.purpose, "analytics");
  assert.equal(result.request_id, "resolver-request-1");
  assert.equal(result.evidence_sha256, row.evidence_sha256);
  assert.equal(result.observation_id, "observation-1");
  assert.equal(result.capability_event_id, "cap-event-1");
  assert.equal(result.calibration_required, false);
  assert.equal(result.calibration_id, null);
  assert.equal(result.evidence_event_id, "evidence-event-1");
  assert.equal(result.rights_event_id, "rights-event-1");
  assert.equal(Object.hasOwn(result, "document_bytes"), false);
  assert.match(capture.sql, /ORDER BY latest\.rowid DESC/);
  assert.match(capture.sql, /tenant_identity_link_requests/);
  assert.match(capture.sql, /ve\.id=\(SELECT latest\.id FROM observation_verification_events latest/);
  assert.match(capture.sql, /tenant_resource_grants og/);
  assert.match(capture.sql, /d\.byte_length BETWEEN 1 AND 1048576/);
  assert.match(capture.sql, /lab\.byte_length BETWEEN 1 AND 1048576/);
  assert.match(capture.sql, /LEFT JOIN source_calibration_profiles p/);
  assert.match(capture.sql, /latest\.id FROM sensor_source_mapping_events latest/);
  assert.match(capture.sql, /latest\.id FROM sensor_calibration_verification_events latest/);
  assert.match(capture.sql, /og.resource_type=/);
  assert.equal(capture.values[0], "observation-1");
  assert.equal(capture.values[8], "access-subject-1");
  assert.equal(capture.values[9], "access-subject-1");
});

test("requires current exact-scope mapping and calibration for calibration-required capabilities", async () => {
  const row = await validRow({
    calibration_required: 1,
    calibration_profile_id: "profile-1",
    sensor_mapping_id: "mapping-1",
    sensor_id: "sensor-1",
    mapping_effective_from: "2026-01-01T00:00:00Z",
    mapping_effective_to: null,
    mapping_event_id: "mapping-event-1",
    mapping_event_type: "verified",
    calibration_id: "calibration-1",
    calibrated_at: "2026-11-01T00:00:00Z",
    valid_until: "2026-12-01T00:00:00Z",
    calibration_event_id: "calibration-event-1",
    calibration_event_type: "verified",
    certificate_evidence_id: "lab-certificate-1",
    calibration_event_evidence_ref: "lab-certificate-1",
    calibration_certificate_id: "lab-certificate-1",
    calibration_certificate_sha256: null,
    calibration_certificate_bytes: pdf,
    calibration_certificate_byte_length: pdf.byteLength,
  });
  const certificateSha = await digest(pdf);
  row.calibration_certificate_sha256 = certificateSha;
  const verified = await request(dbWith({ results: [row] }));
  assert.equal(verified.ok, true);
  assert.equal(verified.calibration_required, true);
  assert.equal(verified.calibration_profile_ref, "profile-1");
  assert.equal(verified.sensor_mapping_id, "mapping-1");
  assert.equal(verified.mapping_event_id, "mapping-event-1");
  assert.equal(verified.calibration_id, "calibration-1");
  assert.equal(verified.calibration_event_id, "calibration-event-1");
  assert.equal(verified.calibration_certificate_id, "lab-certificate-1");
  assert.equal(verified.calibration_certificate_sha256, row.calibration_certificate_sha256);
  assert.equal(verified.calibration_valid_until, "2026-12-01T00:00:00Z");
});

test("abstains when a required mapping or calibration is missing, revoked, out of window, or expired", async () => {
  const certificateSha = await digest(pdf);
  const valid = {
    calibration_required: 1,
    calibration_profile_id: "profile-1",
    sensor_mapping_id: "mapping-1",
    sensor_id: "sensor-1",
    mapping_effective_from: "2026-01-01T00:00:00Z",
    mapping_effective_to: null,
    mapping_event_id: "mapping-event-1",
    mapping_event_type: "verified",
    calibration_id: "calibration-1",
    calibrated_at: "2026-11-01T00:00:00Z",
    valid_until: "2026-12-01T00:00:00Z",
    calibration_event_id: "calibration-event-1",
    calibration_event_type: "verified",
    certificate_evidence_id: "lab-certificate-1",
    calibration_event_evidence_ref: "lab-certificate-1",
    calibration_certificate_id: "lab-certificate-1",
    calibration_certificate_sha256: certificateSha,
    calibration_certificate_bytes: pdf,
    calibration_certificate_byte_length: pdf.byteLength,
  };
  for (const overrides of [
    { sensor_mapping_id: null },
    { mapping_event_id: null },
    { mapping_event_type: "revoked" },
    { mapping_effective_from: "2026-11-29T12:00:00.001Z" },
    { mapping_effective_to: now },
    { calibration_id: null },
    { calibration_event_id: null },
    { calibration_event_type: "revoked" },
    { certificate_evidence_id: null },
    { calibration_event_evidence_ref: "other-certificate" },
    { calibration_certificate_id: null },
    { calibration_certificate_byte_length: 999 },
    { calibration_certificate_byte_length: 1024 * 1024 + 1 },
    { calibration_certificate_bytes: new TextEncoder().encode("altered certificate") },
    { calibrated_at: "2026-11-29T12:30:00Z" },
    { valid_until: now },
  ]) {
    const row = await validRow({ ...valid, ...overrides });
    const result = await request(dbWith({ results: [row] }));
    assert.deepEqual(result, { ok: false, reason: "evidence_not_current" });
  }
});

test("abstains when persisted evidence bytes are altered or exceed the read bound", async () => {
  for (const overrides of [
    { document_bytes: new TextEncoder().encode("%PDF-1.7\\nchanged") },
    { byte_length: 1024 * 1024 + 1 },
  ]) {
    const row = await validRow(overrides);
    const result = await request(dbWith({ results: [row] }));
    assert.deepEqual(result, { ok: false, reason: "evidence_not_current" });
  }
});

test("abstains when analytics is not explicitly permitted even if model_training is", async () => {
  const row = await validRow({ permitted_purposes_json: '["model_training","storage"]' });
  const result = await request(dbWith({ results: [row] }));
  assert.deepEqual(result, { ok: false, reason: "evidence_not_current" });
});

test("abstains on unstructured rights restrictions rather than guessing their meaning", async () => {
  const row = await validRow({ restrictions_json: '["no commercial inference"]' });
  const result = await request(dbWith({ results: [row] }));
  assert.deepEqual(result, { ok: false, reason: "evidence_not_current" });
});

test("abstains when the capability or any latest governance event is not current", async () => {
  for (const overrides of [
    { capability_status: "revoked" },
    { capability_event_type: "revoked" },
    { evidence_event_type: "revoked" },
    { rights_event_type: "revoked" },
    { verification_status: "unverified" },
  ]) {
    const row = await validRow(overrides);
    const result = await request(dbWith({ results: [row] }));
    assert.equal(result.ok, false);
  }
});

test("abstains when observation freshness exceeds capability age or future-skew limits", async () => {
  for (const overrides of [
    { observed_at: "2026-11-28T11:59:59Z", max_age_seconds: 60 },
    { observed_at: "2026-11-29T12:05:01Z", max_future_skew_seconds: 300 },
    { max_age_seconds: 0 },
    { max_future_skew_seconds: -1 },
  ]) {
    const row = await validRow(overrides);
    const result = await request(dbWith({ results: [row] }));
    assert.equal(result.ok, false);
  }
});

test("abstains at retention and rights-window boundaries", async () => {
  for (const overrides of [
    { retention_until: now },
    { rights_effective_from: "2026-11-29T12:00:00.001Z" },
    { rights_effective_to: now },
    { evidence_effective_to: now },
  ]) {
    const row = await validRow(overrides);
    const result = await request(dbWith({ results: [row] }));
    assert.equal(result.ok, false);
  }
});

test("abstains when persisted feature scope differs from the model selector", async () => {
  const row = await validRow({ metric: "air_temperature" });
  const result = await request(dbWith({ results: [row] }), {
    expected: { metric: "soil_moisture" },
  });
  assert.equal(result.ok, false);
});

test("does not disclose cross-tenant existence when selector resolves no authorized row", async () => {
  const result = await request(dbWith({ results: [] }));
  assert.deepEqual(result, { ok: false, reason: "evidence_unavailable" });
});

test("revalidates exact tenant and resource scope in returned D1 rows", async () => {
  const row = await validRow({ tenant_id: "tenant-attacker" });
  const result = await request(dbWith({ results: [row] }));
  assert.deepEqual(result, { ok: false, reason: "evidence_scope_mismatch" });
});

test("fails closed on ambiguous or malformed D1 results", async () => {
  const row = await validRow();
  assert.deepEqual(await request(dbWith({ results: [row, row] })),
    { ok: false, reason: "evidence_unavailable" });
  assert.deepEqual(await request(dbWith({ rows: [row] })),
    { ok: false, reason: "evidence_storage_unavailable" });
});

test("rejects caller-selected purpose, identity substitution and malformed selectors", async () => {
  const row = await validRow();
  assert.deepEqual(await request(dbWith({ results: [row] }), {
    purpose: "model_training",
  }), { ok: false, reason: "evidence_scope_mismatch" });
  assert.deepEqual(await request(dbWith({ results: [row] }), {
    accessSubject: "different-subject",
  }), { ok: false, reason: "evidence_scope_mismatch" });
  assert.deepEqual(await request(dbWith({ results: [row] }), {
    expected: { purpose: "model_training" },
  }), { ok: false, reason: "evidence_scope_mismatch" });
});
