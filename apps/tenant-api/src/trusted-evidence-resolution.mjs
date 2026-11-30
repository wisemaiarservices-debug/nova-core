const PURPOSE = "analytics";
const RESOLVER_VERSION = "trusted-evidence-v1";
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SUBJECT = value => typeof value === "string" && value.length > 0 &&
  value.length <= 200 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const TEXT = (value, max) => typeof value === "string" && value.length > 0 &&
  value.length <= max && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const HEX = /^[a-f0-9]{64}$/;

function unavailable(reason = "evidence_unavailable") {
  return Object.freeze({ ok: false, reason });
}

function currentWindow(from, to, now) {
  const instant = Date.parse(now);
  const start = from === null ? null : Date.parse(from);
  const end = to === null ? null : Date.parse(to);
  return (from === null || Number.isFinite(start) && start <= instant) &&
    (to === null || Number.isFinite(end) && instant < end);
}

function parseArray(value) {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value) && value.every(byte =>
    Number.isInteger(byte) && byte >= 0 && byte <= 255)) return Uint8Array.from(value);
  return null;
}

async function digestHex(bytes, cryptoProvider) {
  if (!cryptoProvider?.subtle?.digest) throw new Error("crypto_unavailable");
  const digest = await cryptoProvider.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

const RESOLUTION_SQL = `
SELECT
  o.id AS observation_id, o.tenant_id, o.site_id, o.asset_id, o.source_id,
  o.module, o.metric, o.value, o.unit, o.observed_at, o.ingested_at,
  o.verification_status, o.retention_until, o.quality_flags_json,
  o.source_capability_id, o.measurement_kind, o.acquisition_protocol,
  o.protocol_version, o.sampling_mode, o.sampling_interval_seconds,
  c.id AS capability_id, c.status AS capability_status, c.quantity_semantics,
  c.max_age_seconds, c.max_future_skew_seconds, c.allowed_quality_flags_json,
  ce.id AS capability_event_id, ce.event_type AS capability_event_type,
  d.id AS evidence_document_id, d.sha256 AS evidence_sha256,
  d.document_bytes, d.byte_length, d.effective_from AS evidence_effective_from,
  d.effective_to AS evidence_effective_to,
  ee.id AS evidence_event_id, ee.event_type AS evidence_event_type,
  ee.reviewed_sha256 AS evidence_reviewed_sha256,
  rd.id AS rights_declaration_id, rd.declaration_sha256,
  rd.supporting_evidence_sha256, rd.permitted_purposes_json,
  rd.restrictions_json, rd.effective_from AS rights_effective_from,
  rd.effective_to AS rights_effective_to,
  re.id AS rights_event_id, re.event_type AS rights_event_type,
  re.reviewed_declaration_sha256, re.reviewed_evidence_sha256,
  ve.id AS observation_verification_event_id
FROM observations o
JOIN tenants t ON t.id=o.tenant_id AND t.status='active'
JOIN sites s ON s.id=o.site_id AND s.tenant_id=o.tenant_id AND s.status='active'
JOIN sources src ON src.id=o.source_id AND src.tenant_id=o.tenant_id
  AND src.verification_status='verified'
  AND (src.site_id IS NULL OR src.site_id=o.site_id)
JOIN source_capabilities c ON c.id=o.source_capability_id
  AND c.tenant_id=o.tenant_id AND c.site_id=o.site_id
  AND c.source_id=o.source_id AND c.asset_id IS o.asset_id
  AND c.module=o.module AND c.metric=o.metric AND c.unit=o.unit
  AND c.measurement_kind=o.measurement_kind
  AND c.acquisition_protocol=o.acquisition_protocol
  AND c.protocol_version=o.protocol_version
  AND c.sampling_mode=o.sampling_mode
  AND ((c.sampling_mode='interval' AND c.interval_seconds=o.sampling_interval_seconds)
    OR (c.sampling_mode='event' AND o.sampling_interval_seconds IS NULL))
JOIN source_capability_events ce ON ce.capability_id=c.id
  AND ce.tenant_id=c.tenant_id AND ce.site_id=c.site_id AND ce.source_id=c.source_id
  AND ce.id=(SELECT latest.id FROM source_capability_events latest
    WHERE latest.capability_id=c.id ORDER BY latest.rowid DESC LIMIT 1)
  AND ce.event_type='approved'
JOIN source_evidence_documents d ON d.id=c.evidence_ref
  AND d.tenant_id=c.tenant_id AND d.site_id=c.site_id AND d.source_id=c.source_id
JOIN source_evidence_events ee ON ee.evidence_id=d.id
  AND ee.tenant_id=d.tenant_id AND ee.site_id=d.site_id AND ee.source_id=d.source_id
  AND ee.id=(SELECT latest.id FROM source_evidence_events latest
    WHERE latest.evidence_id=d.id ORDER BY latest.rowid DESC LIMIT 1)
  AND ee.event_type='verified'
JOIN source_data_rights_declarations rd ON rd.id=c.data_rights_ref
  AND rd.tenant_id=c.tenant_id AND rd.site_id=c.site_id AND rd.source_id=c.source_id
  AND rd.asset_id IS c.asset_id
  AND rd.supporting_evidence_id=d.id
  AND rd.supporting_evidence_sha256=d.sha256
JOIN source_data_rights_events re ON re.declaration_id=rd.id
  AND re.tenant_id=rd.tenant_id AND re.site_id=rd.site_id AND re.source_id=rd.source_id
  AND re.id=(SELECT latest.id FROM source_data_rights_events latest
    WHERE latest.declaration_id=rd.id ORDER BY latest.rowid DESC LIMIT 1)
  AND re.event_type='approved'
JOIN observation_verification_events ve ON ve.observation_id=o.id
  AND ve.tenant_id=o.tenant_id AND ve.site_id=o.site_id
  AND ve.id=(SELECT latest.id FROM observation_verification_events latest
    WHERE latest.observation_id=o.id AND latest.tenant_id=o.tenant_id
      AND latest.site_id=o.site_id ORDER BY latest.rowid DESC LIMIT 1)
  AND ve.event_type='verified'
WHERE o.id=? AND o.tenant_id=? AND o.site_id=?
  AND o.verification_status='verified'
  AND o.retention_until IS NOT NULL AND julianday(o.retention_until)>julianday(?)
  AND (d.effective_from IS NULL OR julianday(d.effective_from)<=julianday(?))
  AND (d.effective_to IS NULL OR julianday(d.effective_to)>julianday(?))
  AND julianday(rd.effective_from)<=julianday(?)
  AND (rd.effective_to IS NULL OR julianday(rd.effective_to)>julianday(?))
  AND EXISTS (
    SELECT 1 FROM tenant_memberships m
    JOIN tenant_resource_grants g ON g.tenant_id=m.tenant_id AND g.subject=m.subject
      AND g.resource_type='site' AND g.resource_id=o.site_id AND g.action='read'
    WHERE m.tenant_id=o.tenant_id AND m.subject=?
      AND m.status='active' AND m.role IN
        ('tenant_owner','tenant_admin','operator','analyst','viewer','service')
  )
  AND EXISTS (
    SELECT 1 FROM tenant_resource_grants og
    WHERE og.tenant_id=o.tenant_id AND og.subject=?
      AND og.resource_type='observation' AND og.resource_id=o.id AND og.action='read'
  )
  AND EXISTS (
    SELECT 1 FROM tenant_identity_link_requests il
    WHERE il.tenant_id=o.tenant_id AND il.status='approved'
      AND il.supabase_issuer=? AND il.supabase_subject=?
      AND il.cloudflare_issuer=? AND il.cloudflare_subject=?
  )
  AND (? IS NULL OR o.metric=?)
  AND (? IS NULL OR o.unit=?)
  AND (? IS NULL OR o.measurement_kind=?)
  AND (? IS NULL OR o.acquisition_protocol=?)
  AND (? IS NULL OR o.protocol_version=?)
LIMIT 2
`;

export async function resolveTrustedEvidence(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return unavailable("evidence_scope_mismatch");
  }
  const allowedKeys = new Set([
    "db", "tenantId", "siteId", "observationId", "principalSubject", "requestId",
    "supabaseIssuer", "supabaseSubject", "accessIssuer", "accessSubject",
    "expected", "now", "cryptoProvider",
  ]);
  if (Object.keys(options).some(key => !allowedKeys.has(key))) {
    return unavailable("evidence_scope_mismatch");
  }
  const {
    db, tenantId, siteId, observationId, principalSubject, requestId,
    supabaseIssuer, supabaseSubject, accessIssuer, accessSubject,
    expected = {}, now = new Date().toISOString(),
    cryptoProvider = globalThis.crypto,
  } = options;
  if (!db || typeof db.prepare !== "function" ||
      !ID.test(tenantId ?? "") || !ID.test(siteId ?? "") ||
      !ID.test(observationId ?? "") || !ID.test(requestId ?? "") || !SUBJECT(principalSubject) ||
      !TEXT(supabaseIssuer, 300) || !SUBJECT(supabaseSubject) ||
      !TEXT(accessIssuer, 300) || !SUBJECT(accessSubject) ||
      accessSubject !== principalSubject ||
      typeof now !== "string" || !Number.isFinite(Date.parse(now)) ||
      !expected || typeof expected !== "object" || Array.isArray(expected) ||
      Object.keys(expected).some(key => ![
        "metric", "unit", "measurement_kind", "acquisition_protocol", "protocol_version",
      ].includes(key))) return unavailable("evidence_scope_mismatch");

  const optional = ["metric", "unit", "measurement_kind", "acquisition_protocol", "protocol_version"];
  for (const key of optional) {
    if (expected[key] !== undefined && !TEXT(expected[key], 120)) {
      return unavailable("evidence_scope_mismatch");
    }
  }

  try {
    const values = [
      observationId, tenantId, siteId, now, now, now, now, now,
      principalSubject, principalSubject, supabaseIssuer, supabaseSubject, accessIssuer, accessSubject,
    ];
    for (const key of optional) values.push(expected[key] ?? null, expected[key] ?? null);
    const result = await db.prepare(RESOLUTION_SQL).bind(...values).all();
    if (!result || !Array.isArray(result.results)) return unavailable("evidence_storage_unavailable");
    if (result.results.length !== 1) return unavailable("evidence_unavailable");
    const row = result.results[0];
    if (row.tenant_id !== tenantId || row.site_id !== siteId ||
        row.observation_id !== observationId || !TEXT(row.source_id, 160) ||
        !TEXT(row.capability_id, 160) || !TEXT(row.evidence_document_id, 176) ||
        !TEXT(row.rights_declaration_id, 174)) {
      return unavailable("evidence_scope_mismatch");
    }

    if (optional.some(key => expected[key] !== undefined && row[key] !== expected[key])) {
      return unavailable("evidence_scope_mismatch");
    }

    const purposes = parseArray(row.permitted_purposes_json);
    const restrictions = parseArray(row.restrictions_json);
    const qualityFlags = parseArray(row.quality_flags_json);
    const allowedFlags = parseArray(row.allowed_quality_flags_json);
    if (!purposes || !purposes.includes(PURPOSE) || !restrictions ||
        restrictions.length !== 0 || !qualityFlags || !allowedFlags ||
        qualityFlags.some(flag => typeof flag !== "string" || !allowedFlags.includes(flag)) ||
        new Set(qualityFlags).size !== qualityFlags.length ||
        row.capability_status !== "approved" || row.capability_event_type !== "approved" ||
        row.evidence_event_type !== "verified" || row.rights_event_type !== "approved" ||
        row.verification_status !== "verified" ||
        !Number.isFinite(row.value) ||
        !Number.isInteger(row.max_age_seconds) || row.max_age_seconds < 1 ||
        !Number.isInteger(row.max_future_skew_seconds) || row.max_future_skew_seconds < 0 ||
        !Number.isFinite(Date.parse(row.observed_at)) ||
        Date.parse(row.observed_at) < Date.parse(now) - row.max_age_seconds * 1000 ||
        Date.parse(row.observed_at) > Date.parse(now) + row.max_future_skew_seconds * 1000 ||
        !currentWindow(row.evidence_effective_from, row.evidence_effective_to, now) ||
        !currentWindow(row.rights_effective_from, row.rights_effective_to, now) ||
        !Number.isFinite(Date.parse(row.retention_until)) || Date.parse(row.retention_until) <= Date.parse(now) ||
        !TEXT(row.observation_verification_event_id, 160) ||
        !TEXT(row.capability_event_id, 160) || !TEXT(row.evidence_event_id, 160) ||
        !TEXT(row.rights_event_id, 160) ||
        !HEX.test(row.evidence_sha256 ?? "") ||
        row.evidence_sha256 !== row.evidence_reviewed_sha256 ||
        row.evidence_sha256 !== row.supporting_evidence_sha256 ||
        row.evidence_sha256 !== row.reviewed_evidence_sha256 ||
        !HEX.test(row.declaration_sha256 ?? "") ||
        row.declaration_sha256 !== row.reviewed_declaration_sha256 ||
        !Number.isInteger(row.byte_length) || row.byte_length < 1 ||
        row.byte_length > 1024 * 1024) return unavailable("evidence_not_current");

    const bytes = bytesOf(row.document_bytes);
    if (!bytes || bytes.byteLength !== row.byte_length) return unavailable("evidence_not_current");
    const computedDigest = await digestHex(bytes, cryptoProvider);
    if (computedDigest !== row.evidence_sha256) return unavailable("evidence_not_current");

    return Object.freeze({
      ok: true,
      purpose: PURPOSE,
      resolver_version: RESOLVER_VERSION,
      request_id: requestId,
      tenant_id: row.tenant_id,
      site_id: row.site_id,
      observation_id: row.observation_id,
      source_id: row.source_id,
      capability_id: row.capability_id,
      evidence_document_id: row.evidence_document_id,
      evidence_sha256: computedDigest,
      rights_declaration_id: row.rights_declaration_id,
      rights_effective_from: row.rights_effective_from,
      rights_effective_to: row.rights_effective_to,
      metric: row.metric,
      value: row.value,
      unit: row.unit,
      observed_at: row.observed_at,
      ingested_at: row.ingested_at,
      measurement_kind: row.measurement_kind,
      acquisition_protocol: row.acquisition_protocol,
      protocol_version: row.protocol_version,
      sampling_mode: row.sampling_mode,
      sampling_interval_seconds: row.sampling_interval_seconds,
      quantity_semantics: row.quantity_semantics,
      quality_flags: Object.freeze([...qualityFlags]),
      verification_event_id: row.observation_verification_event_id,
      capability_event_id: row.capability_event_id,
      evidence_event_id: row.evidence_event_id,
      rights_event_id: row.rights_event_id,
    });
  } catch {
    return unavailable("evidence_storage_unavailable");
  }
}
