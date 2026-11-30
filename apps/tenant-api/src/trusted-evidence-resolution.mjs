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
  c.id AS capability_id, c.version AS capability_version,
  c.status AS capability_status, c.quantity_semantics,
  ec.id AS evidence_classification_id, ec.evidence_class,
  ec.capability_version AS evidence_classification_capability_version,
  ec.classification_sha256, ece.id AS evidence_classification_event_id,
  ece.event_type AS evidence_classification_event_type,
  c.max_age_seconds, c.max_future_skew_seconds, c.allowed_quality_flags_json,
  c.calibration_required, c.calibration_profile_ref,
  ce.id AS capability_event_id, ce.event_type AS capability_event_type,
  p.profile_ref AS calibration_profile_id,
  m.id AS sensor_mapping_id, m.sensor_id, m.effective_from AS mapping_effective_from,
  m.effective_to AS mapping_effective_to,
  me.id AS mapping_event_id, me.event_type AS mapping_event_type,
  cal.id AS calibration_id, cal.calibrated_at, cal.valid_until,
  cal.certificate_evidence_id,
  cve.id AS calibration_event_id, cve.event_type AS calibration_event_type,
  cve.evidence_ref AS calibration_event_evidence_ref,
  lab.id AS calibration_certificate_id, lab.sha256 AS calibration_certificate_sha256,
  lab.document_bytes AS calibration_certificate_bytes,
  lab.byte_length AS calibration_certificate_byte_length,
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
LEFT JOIN source_calibration_profiles p ON c.calibration_required=1
  AND p.profile_ref=c.calibration_profile_ref
  AND p.tenant_id=c.tenant_id AND p.site_id=c.site_id
  AND p.asset_id IS c.asset_id AND p.source_id=c.source_id
  AND p.parameter=c.metric AND p.unit=c.unit
LEFT JOIN sensor_source_identity_mappings m ON m.id=p.mapping_id
  AND m.tenant_id=p.tenant_id AND m.site_id=p.site_id
  AND m.asset_id=p.asset_id AND m.source_id=p.source_id
  AND m.parameter=p.parameter AND m.unit=p.unit
LEFT JOIN sensor_source_mapping_events me ON me.mapping_id=m.id
  AND me.tenant_id=m.tenant_id AND me.site_id=m.site_id
  AND me.asset_id=m.asset_id AND me.source_id=m.source_id
  AND me.id=(SELECT latest.id FROM sensor_source_mapping_events latest
    WHERE latest.tenant_id=m.tenant_id AND latest.mapping_id=m.id
    ORDER BY latest.rowid DESC LIMIT 1)
  AND me.event_type='verified'
LEFT JOIN sensor_calibrations cal ON cal.tenant_id=m.tenant_id
  AND cal.site_id=m.site_id AND cal.asset_id=m.asset_id
  AND cal.sensor_id=m.sensor_id AND cal.parameter=m.parameter AND cal.unit=m.unit
  AND julianday(cal.calibrated_at)<=julianday(o.observed_at)
  AND julianday(cal.valid_until)>julianday(o.observed_at)
LEFT JOIN sensor_calibration_verification_events cve ON cve.calibration_id=cal.id
  AND cve.tenant_id=cal.tenant_id AND cve.site_id=cal.site_id
  AND cve.asset_id=cal.asset_id
  AND cve.id=(SELECT latest.id FROM sensor_calibration_verification_events latest
    WHERE latest.tenant_id=cal.tenant_id AND latest.calibration_id=cal.id
    ORDER BY latest.rowid DESC LIMIT 1)
  AND cve.event_type='verified'
LEFT JOIN laboratory_report_evidence lab ON c.calibration_required=1
  AND lab.id=cal.certificate_evidence_id
  AND lab.tenant_id=cal.tenant_id AND lab.site_id=cal.site_id
  AND cve.evidence_ref=lab.id
JOIN source_capability_events ce ON ce.capability_id=c.id
  AND ce.tenant_id=c.tenant_id AND ce.site_id=c.site_id AND ce.source_id=c.source_id
  AND ce.id=(SELECT latest.id FROM source_capability_events latest
    WHERE latest.capability_id=c.id ORDER BY latest.rowid DESC LIMIT 1)
  AND ce.event_type='approved'
JOIN source_capability_evidence_classifications ec ON ec.capability_id=c.id
  AND ec.tenant_id=c.tenant_id AND ec.site_id=c.site_id
  AND ec.source_id=c.source_id AND ec.asset_id IS c.asset_id
  AND ec.capability_version=c.version
JOIN source_capability_evidence_classification_events ece
  ON ece.classification_id=ec.id
  AND ece.tenant_id=ec.tenant_id AND ece.site_id=ec.site_id
  AND ece.source_id=ec.source_id AND ece.capability_id=ec.capability_id
  AND ece.capability_version=ec.capability_version
  AND ece.reviewed_classification_sha256=ec.classification_sha256
  AND ece.id=(SELECT latest.id
    FROM source_capability_evidence_classification_events latest
    WHERE latest.classification_id=ec.id ORDER BY latest.rowid DESC LIMIT 1)
  AND ece.event_type='approved'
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

    if (row.calibration_required !== 0 && row.calibration_required !== 1) {
      return unavailable("evidence_not_current");
    }
    if (row.calibration_required === 1) {
      const certificateBytes = bytesOf(row.calibration_certificate_bytes);
      if (!certificateBytes || certificateBytes.byteLength !== row.calibration_certificate_byte_length ||
          await digestHex(certificateBytes, cryptoProvider) !== row.calibration_certificate_sha256) {
        return unavailable("evidence_not_current");
      }
      const mappingCurrent = currentWindow(
        row.mapping_effective_from, row.mapping_effective_to, now,
      );
      const mappingAtObservation = currentWindow(
        row.mapping_effective_from, row.mapping_effective_to, row.observed_at,
      );
      if (!TEXT(row.calibration_profile_id, 160) ||
          !TEXT(row.sensor_mapping_id, 160) ||
          !TEXT(row.sensor_id, 160) ||
          !TEXT(row.mapping_event_id, 160) ||
          row.mapping_event_type !== "verified" ||
          !TEXT(row.calibration_id, 160) ||
          !TEXT(row.calibration_event_id, 160) ||
          row.calibration_event_type !== "verified" ||
          !TEXT(row.certificate_evidence_id, 160) ||
          row.calibration_event_evidence_ref !== row.certificate_evidence_id ||
          row.calibration_certificate_id !== row.certificate_evidence_id ||
          !HEX.test(row.calibration_certificate_sha256 ?? "") ||
          !Number.isInteger(row.calibration_certificate_byte_length) ||
          row.calibration_certificate_byte_length < 1 ||
          row.calibration_certificate_byte_length > 1024 * 1024 ||
          !mappingCurrent || !mappingAtObservation ||
          !Number.isFinite(Date.parse(row.calibrated_at)) ||
          Date.parse(row.calibrated_at) > Date.parse(row.observed_at) ||
          !Number.isFinite(Date.parse(row.valid_until)) ||
          Date.parse(row.valid_until) <= Date.parse(row.observed_at) ||
          Date.parse(row.valid_until) <= Date.parse(now)) {
        return unavailable("evidence_not_current");
      }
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
        !TEXT(row.evidence_classification_id, 160) ||
        !["field_observation", "provider_observation", "satellite_derived",
          "reanalysis", "gridded_model_product", "model_estimate",
          "scenario_simulation"].includes(row.evidence_class) ||
        !Number.isInteger(row.evidence_classification_capability_version) ||
        row.evidence_classification_capability_version < 1 ||
        row.evidence_classification_capability_version > 1000000 ||
        !Number.isInteger(row.capability_version) ||
        row.evidence_classification_capability_version !== row.capability_version ||
        !HEX.test(row.classification_sha256 ?? "") ||
        !TEXT(row.evidence_classification_event_id, 160) ||
        row.evidence_classification_event_type !== "approved" ||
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
      evidence_classification_id: row.evidence_classification_id,
      evidence_class: row.evidence_class,
      evidence_classification_capability_version: row.evidence_classification_capability_version,
      evidence_classification_sha256: row.classification_sha256,
      evidence_classification_event_id: row.evidence_classification_event_id,
      calibration_required: row.calibration_required === 1,
      calibration_profile_ref: row.calibration_required === 1 ? row.calibration_profile_id : null,
      sensor_mapping_id: row.calibration_required === 1 ? row.sensor_mapping_id : null,
      mapping_event_id: row.calibration_required === 1 ? row.mapping_event_id : null,
      calibration_id: row.calibration_required === 1 ? row.calibration_id : null,
      calibration_event_id: row.calibration_required === 1 ? row.calibration_event_id : null,
      calibration_certificate_id: row.calibration_required === 1 ? row.calibration_certificate_id : null,
      calibration_certificate_sha256: row.calibration_required === 1 ? row.calibration_certificate_sha256 : null,
      calibration_valid_until: row.calibration_required === 1 ? row.valid_until : null,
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
