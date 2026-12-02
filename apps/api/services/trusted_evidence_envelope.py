"""Verify short-lived, server-signed evidence envelopes from the trusted tenant resolver.

This module does not fetch evidence, authenticate end users, or select models. It
only validates the private Worker-to-Worker assertion before a caller maps the
verified metadata into the canonical applicability evaluator.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator


EvidenceClass = Literal[
    "field_observation",
    "provider_observation",
    "satellite_derived",
    "reanalysis",
    "gridded_model_product",
    "model_estimate",
    "scenario_simulation",
]

_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,175}$")
_METRIC = re.compile(r"^[a-z][a-z0-9_.-]{0,119}$")
_SHA256 = re.compile(r"^[a-f0-9]{64}$")
_SIGNATURE = re.compile(r"^[a-f0-9]{64}$")
_MAX_BODY_BYTES = 16 * 1024
_MAX_TTL_SECONDS = 120


class TrustedEvidenceEnvelopeError(ValueError):
    """Raised when an internal trusted-evidence assertion cannot be verified."""


_VERIFICATION_TOKEN = object()


class TrustedEvidenceEnvelope(BaseModel):
    """Strict, bounded claims emitted only by the trusted tenant evidence resolver."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    schema_version: Literal[1]
    purpose: Literal["analytics"]
    resolver_version: Literal["trusted-evidence-v1"]
    request_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    tenant_id: str = Field(min_length=1, max_length=120, pattern=_IDENTIFIER.pattern)
    site_id: str = Field(min_length=1, max_length=120, pattern=_IDENTIFIER.pattern)
    observation_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    source_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    capability_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    evidence_classification_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    evidence_class: EvidenceClass
    evidence_classification_capability_version: int = Field(ge=1, le=1_000_000)
    evidence_classification_sha256: str = Field(pattern=_SHA256.pattern)
    evidence_classification_event_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    evidence_document_id: str = Field(min_length=1, max_length=176, pattern=_IDENTIFIER.pattern)
    evidence_sha256: str = Field(pattern=_SHA256.pattern)
    rights_declaration_id: str = Field(min_length=1, max_length=174, pattern=_IDENTIFIER.pattern)
    rights_event_id: str = Field(min_length=1, max_length=160, pattern=_IDENTIFIER.pattern)
    metric: str = Field(min_length=1, max_length=120, pattern=_METRIC.pattern)
    unit: str = Field(min_length=1, max_length=48)
    issued_at: int = Field(ge=0)
    expires_at: int = Field(ge=1)
    issuer: str = Field(min_length=1, max_length=300)
    audience: str = Field(min_length=1, max_length=300)

    @field_validator("unit", "issuer", "audience")
    @classmethod
    def reject_whitespace_edges_and_controls(cls, value: str) -> str:
        if value.strip() != value or any(ord(character) <= 31 or ord(character) == 127 for character in value):
            raise ValueError("claim contains whitespace edges or control characters")
        return value


@dataclass(frozen=True, init=False)
class VerifiedTrustedEvidenceEnvelope:
    """Process-local marker produced only by the verifier's success path."""

    claims: TrustedEvidenceEnvelope

    def __init__(self, claims: TrustedEvidenceEnvelope, *, _token: object = None):
        if _token is not _VERIFICATION_TOKEN:
            raise TrustedEvidenceEnvelopeError("unverified_envelope_object")
        object.__setattr__(self, "claims", claims)

    def __getattr__(self, name: str):
        return getattr(self.claims, name)


def _reject_duplicate_members(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise TrustedEvidenceEnvelopeError("duplicate_json_member")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> None:
    raise TrustedEvidenceEnvelopeError("invalid_json_constant")


def canonical_envelope_bytes(envelope: TrustedEvidenceEnvelope) -> bytes:
    """Return the single canonical representation covered by the HMAC."""
    return json.dumps(
        envelope.model_dump(mode="json"),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def verify_trusted_evidence_envelope(
    raw_body: bytes,
    signature: str,
    secret: str,
    *,
    expected_issuer: str,
    expected_audience: str,
    now: int | None = None,
) -> VerifiedTrustedEvidenceEnvelope:
    """Verify exact claims, canonical HMAC-SHA256 and a maximum 120-second lifetime."""
    if not isinstance(raw_body, bytes) or not raw_body or len(raw_body) > _MAX_BODY_BYTES:
        raise TrustedEvidenceEnvelopeError("invalid_envelope_size")
    if not isinstance(secret, str) or len(secret.encode("utf-8")) < 32:
        raise TrustedEvidenceEnvelopeError("verification_unavailable")
    if not isinstance(signature, str) or not _SIGNATURE.fullmatch(signature):
        raise TrustedEvidenceEnvelopeError("invalid_signature")
    if (not isinstance(expected_issuer, str) or not expected_issuer or
            expected_issuer.strip() != expected_issuer or any(ord(c) <= 31 or ord(c) == 127 for c in expected_issuer)):
        raise TrustedEvidenceEnvelopeError("verification_unavailable")
    if (not isinstance(expected_audience, str) or not expected_audience or
            expected_audience.strip() != expected_audience or any(ord(c) <= 31 or ord(c) == 127 for c in expected_audience)):
        raise TrustedEvidenceEnvelopeError("verification_unavailable")

    try:
        decoded = raw_body.decode("utf-8", errors="strict")
        payload = json.loads(
            decoded,
            object_pairs_hook=_reject_duplicate_members,
            parse_constant=_reject_json_constant,
        )
    except TrustedEvidenceEnvelopeError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError, RecursionError) as exc:
        raise TrustedEvidenceEnvelopeError("invalid_envelope_json") from exc

    if not isinstance(payload, dict):
        raise TrustedEvidenceEnvelopeError("invalid_envelope_shape")
    try:
        envelope = TrustedEvidenceEnvelope.model_validate(payload)
    except ValidationError as exc:
        raise TrustedEvidenceEnvelopeError("invalid_envelope_claims") from exc

    expected_signature = hmac.new(
        secret.encode("utf-8"),
        canonical_envelope_bytes(envelope),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(signature, expected_signature):
        raise TrustedEvidenceEnvelopeError("invalid_signature")

    instant = int(time.time()) if now is None else now
    if isinstance(instant, bool) or not isinstance(instant, int) or instant < 0:
        raise TrustedEvidenceEnvelopeError("invalid_clock")
    if envelope.issuer != expected_issuer or envelope.audience != expected_audience:
        raise TrustedEvidenceEnvelopeError("invalid_issuer_or_audience")
    if envelope.issued_at > instant or envelope.expires_at <= instant:
        raise TrustedEvidenceEnvelopeError("expired_or_future_envelope")
    if envelope.expires_at <= envelope.issued_at or envelope.expires_at - envelope.issued_at > _MAX_TTL_SECONDS:
        raise TrustedEvidenceEnvelopeError("invalid_envelope_lifetime")

    return VerifiedTrustedEvidenceEnvelope(envelope, _token=_VERIFICATION_TOKEN)


def available_feature_from_verified_envelope(envelope: VerifiedTrustedEvidenceEnvelope):
    """Map verified resolver claims to the canonical feature contract.

    The evidence_reference is an audit pointer only. Callers must obtain this
    object from verify_trusted_evidence_envelope; it is not a credential itself.
    """
    if not isinstance(envelope, VerifiedTrustedEvidenceEnvelope):
        raise TrustedEvidenceEnvelopeError("unverified_envelope_object")
    try:
        from apps.api.services.model_applicability import AvailableFeature
    except ImportError:
        from services.model_applicability import AvailableFeature

    return AvailableFeature(
        tenant_id=envelope.tenant_id,
        site_id=envelope.site_id,
        metric=envelope.metric,
        unit=envelope.unit,
        evidence_class=envelope.evidence_class,
        evidence_reference=envelope.observation_id,
    )
