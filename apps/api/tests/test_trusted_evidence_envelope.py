import hashlib
import hmac
import json

import pytest

from apps.api.services.trusted_evidence_envelope import (
    TrustedEvidenceEnvelopeError,
    canonical_envelope_bytes,
    verify_trusted_evidence_envelope,
)


SECRET = "test-only-secret-with-at-least-32-bytes"
ISSUER = "https://tenant-api.internal"
AUDIENCE = "nova-core-model-applicability"
NOW = 1_800_000_000


def claims(**overrides):
    values = {
        "schema_version": 1,
        "purpose": "analytics",
        "resolver_version": "trusted-evidence-v1",
        "request_id": "request-001",
        "tenant_id": "tenant-a",
        "site_id": "site-a",
        "observation_id": "observation-001",
        "source_id": "source-001",
        "capability_id": "capability-001",
        "evidence_classification_id": "classification-001",
        "evidence_class": "field_observation",
        "evidence_classification_capability_version": 1,
        "evidence_classification_sha256": "a" * 64,
        "evidence_classification_event_id": "classification-event-001",
        "evidence_document_id": "document-001",
        "evidence_sha256": "b" * 64,
        "rights_declaration_id": "rights-001",
        "rights_event_id": "rights-event-001",
        "metric": "soil.moisture",
        "unit": "% VWC",
        "issued_at": NOW - 10,
        "expires_at": NOW + 50,
        "issuer": ISSUER,
        "audience": AUDIENCE,
    }
    values.update(overrides)
    return values


def signed(values):
    canonical = json.dumps(
        values, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        allow_nan=False,
    ).encode()
    return canonical, hmac.new(SECRET.encode(), canonical, hashlib.sha256).hexdigest()


def verify(values, *, now=NOW, secret=SECRET, issuer=ISSUER, audience=AUDIENCE):
    raw, signature = signed(values)
    return verify_trusted_evidence_envelope(
        raw, signature, secret, expected_issuer=issuer,
        expected_audience=audience, now=now,
    )


def test_valid_envelope_verifies_exact_scope_and_provenance():
    result = verify(claims())
    assert result.tenant_id == "tenant-a"
    assert result.site_id == "site-a"
    assert result.observation_id == "observation-001"
    assert result.evidence_class == "field_observation"
    assert result.metric == "soil.moisture"
    assert result.purpose == "analytics"


def test_signature_tampering_is_rejected():
    raw, signature = signed(claims())
    tampered = raw.replace(b"soil.moisture", b"soil.temperature")
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_signature"):
        verify_trusted_evidence_envelope(
            tampered, signature, SECRET,
            expected_issuer=ISSUER, expected_audience=AUDIENCE, now=NOW,
        )


@pytest.mark.parametrize("overrides", [
    {"issuer": "https://attacker.invalid"},
    {"audience": "other-service"},
    {"purpose": "model_training"},
    {"resolver_version": "unknown"},
    {"schema_version": 2},
    {"evidence_class": "unreviewed_user_claim"},
    {"evidence_classification_sha256": "A" * 64},
    {"evidence_sha256": "not-a-digest"},
    {"metric": "Soil.Moisture"},
    {"evidence_classification_capability_version": True},
])
def test_invalid_claims_fail_closed(overrides):
    with pytest.raises(TrustedEvidenceEnvelopeError):
        verify(claims(**overrides))


def test_expired_future_and_overlong_envelopes_are_rejected():
    with pytest.raises(TrustedEvidenceEnvelopeError, match="expired_or_future"):
        verify(claims(issued_at=NOW - 100, expires_at=NOW))
    with pytest.raises(TrustedEvidenceEnvelopeError, match="expired_or_future"):
        verify(claims(issued_at=NOW + 1, expires_at=NOW + 50))
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_envelope_lifetime"):
        verify(claims(issued_at=NOW - 10, expires_at=NOW + 111))


def test_duplicate_json_members_are_rejected_even_when_signature_is_valid():
    raw = b'{"schema_version":1,"schema_version":1}'
    signature = hmac.new(SECRET.encode(), raw, hashlib.sha256).hexdigest()
    with pytest.raises(TrustedEvidenceEnvelopeError, match="duplicate_json_member"):
        verify_trusted_evidence_envelope(
            raw, signature, SECRET,
            expected_issuer=ISSUER, expected_audience=AUDIENCE, now=NOW,
        )


def test_unknown_fields_and_oversized_body_are_rejected():
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_envelope_claims"):
        verify(claims(caller_supplied_role="tenant_owner"))
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_envelope_size"):
        verify_trusted_evidence_envelope(
            b"x" * (16 * 1024 + 1), "0" * 64, SECRET,
            expected_issuer=ISSUER, expected_audience=AUDIENCE, now=NOW,
        )


def test_missing_or_weak_secret_fails_closed():
    raw, signature = signed(claims())
    with pytest.raises(TrustedEvidenceEnvelopeError, match="verification_unavailable"):
        verify_trusted_evidence_envelope(
            raw, signature, "short",
            expected_issuer=ISSUER, expected_audience=AUDIENCE, now=NOW,
        )


def test_wrong_expected_issuer_or_audience_fails_closed():
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_issuer_or_audience"):
        verify(claims(), issuer="https://other.internal")
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_issuer_or_audience"):
        verify(claims(), audience="other-audience")


def test_canonical_bytes_are_stable_across_key_order():
    from apps.api.services.trusted_evidence_envelope import TrustedEvidenceEnvelope
    first = TrustedEvidenceEnvelope.model_validate(claims())
    second = TrustedEvidenceEnvelope.model_validate(dict(reversed(list(claims().items()))))
    assert canonical_envelope_bytes(first) == canonical_envelope_bytes(second)


def test_verified_envelope_maps_to_tenant_scoped_available_feature():
    from apps.api.services.trusted_evidence_envelope import available_feature_from_verified_envelope
    feature = available_feature_from_verified_envelope(verify(claims()))
    assert feature.tenant_id == "tenant-a"
    assert feature.site_id == "site-a"
    assert feature.metric == "soil.moisture"
    assert feature.evidence_class == "field_observation"
    assert feature.evidence_reference == "observation-001"


def test_feature_mapper_rejects_unverified_dictionary():
    from apps.api.services.trusted_evidence_envelope import available_feature_from_verified_envelope
    with pytest.raises(TrustedEvidenceEnvelopeError, match="unverified_envelope_object"):
        available_feature_from_verified_envelope(claims())


def test_mapper_rejects_a_schema_valid_but_unverified_model_instance():
    from apps.api.services.trusted_evidence_envelope import (
        TrustedEvidenceEnvelope, available_feature_from_verified_envelope,
    )
    unverified = TrustedEvidenceEnvelope.model_validate(claims())
    with pytest.raises(TrustedEvidenceEnvelopeError, match="unverified_envelope_object"):
        available_feature_from_verified_envelope(unverified)


def test_claims_reject_control_characters_and_whitespace_edges():
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_envelope_claims"):
        verify(claims(unit=" % VWC"))
    with pytest.raises(TrustedEvidenceEnvelopeError, match="invalid_envelope_claims"):
        verify(claims(issuer="https://tenant-api.internal\n"))


def test_deeply_nested_json_fails_closed_without_recursion_error():
    raw = b'{"nested":' + b"[" * 8000 + b"0" + b"]" * 8000 + b"}"
    with pytest.raises(TrustedEvidenceEnvelopeError):
        verify_trusted_evidence_envelope(
            raw, "0" * 64, SECRET,
            expected_issuer=ISSUER, expected_audience=AUDIENCE, now=NOW,
        )


def test_verified_resolver_feature_flows_through_canonical_applicability_evaluator():
    from apps.api.services.trusted_evidence_envelope import available_feature_from_verified_envelope
    from apps.api.services.model_applicability import (
        ClientApplicabilityContext,
        FeatureRequirement,
        ModelApplicabilityContract,
        assess_model_applicability,
    )
    feature = available_feature_from_verified_envelope(verify(claims()))
    model = ModelApplicabilityContract(
        model_id="research-screen",
        model_version="1.0",
        domain="agriculture",
        crop_scope="unrestricted",
        climate_scope="unrestricted",
        equipment_scope="unrestricted",
        required_features=(FeatureRequirement(
            metric="soil.moisture",
            accepted_units=("% VWC",),
            accepted_evidence_classes=("field_observation",),
        ),),
        lifecycle="research",
    )
    context = ClientApplicabilityContext(
        tenant_id="tenant-a",
        site_id="site-a",
        domain="agriculture",
        available_features=(feature,),
    )
    result = assess_model_applicability(model, context)
    assert result.status == "research_only"
    assert result.recommendation == "research_only"
