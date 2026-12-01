"""Evidence-gated model applicability and abstention contracts.

This evaluates a declared model envelope against a client capability context.
A scope match is not proof of scientific validity or cross-client generalization.
"""
from __future__ import annotations

import math
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from apps.api.services.equipment_capabilities import EquipmentClass


Domain = Literal["agriculture", "water", "energy", "solar", "infrastructure", "climate"]
EvidenceClass = Literal[
    "field_observation", "provider_observation", "satellite_derived",
    "reanalysis", "gridded_model_product", "model_estimate", "scenario_simulation",
]
Scope = Literal["restricted", "unrestricted", "not_required", "unknown"]
Lifecycle = Literal["research", "offline_evaluated", "independently_validated"]


MAX_FEATURE_REQUIREMENTS = 200
MAX_SUPPORTED_SCOPE_VALUES = 200
MAX_CONTEXT_EQUIPMENT_CLASSES = 100
MAX_MODEL_AREA_M2 = 1_000_000_000_000_000.0


def _normalize_string_tuple(value, label: str) -> tuple[str, ...]:
    """Validate and trim bounded string collections before Pydantic tuple coercion."""
    if not isinstance(value, (list, tuple)):
        raise ValueError(f"{label} must be an array of strings")
    normalized: list[str] = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise ValueError(f"{label} cannot contain blank or non-string values")
        normalized.append(item.strip())
    return tuple(normalized)


class FeatureRequirement(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    metric: str = Field(min_length=1, max_length=120, pattern=r"^[a-z][a-z0-9_.-]*$")
    accepted_units: tuple[str, ...] = Field(min_length=1, max_length=50)
    accepted_evidence_classes: tuple[EvidenceClass, ...] = Field(min_length=1, max_length=7)

    @field_validator("accepted_units", mode="before")
    @classmethod
    def normalize_accepted_units(cls, value):
        return _normalize_string_tuple(value, "accepted units")

    @field_validator("accepted_evidence_classes", mode="before")
    @classmethod
    def validate_accepted_evidence_collection(cls, value):
        return _normalize_string_tuple(value, "accepted evidence classes")

    @field_validator("accepted_units")
    @classmethod
    def nonempty_accepted_units(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        if any(not value for value in values):
            raise ValueError("accepted units must be non-empty")
        return values

    @model_validator(mode="after")
    def validate_accepted_values(self) -> "FeatureRequirement":
        if len(set(self.accepted_units)) != len(self.accepted_units):
            raise ValueError("accepted units must be unique")
        if len(set(self.accepted_evidence_classes)) != len(self.accepted_evidence_classes):
            raise ValueError("accepted evidence classes must be unique")
        return self


class AvailableFeature(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    tenant_id: str = Field(min_length=1, max_length=120)
    site_id: str = Field(min_length=1, max_length=120)
    metric: str = Field(min_length=1, max_length=120, pattern=r"^[a-z][a-z0-9_.-]*$")
    unit: str = Field(min_length=1, max_length=48)
    evidence_class: EvidenceClass
    evidence_reference: str = Field(min_length=1, max_length=240)

    @field_validator("unit", mode="before")
    @classmethod
    def normalize_feature_unit(cls, value):
        if not isinstance(value, str) or not value.strip():
            raise ValueError("feature unit must be a non-empty string")
        return value.strip()


class ModelApplicabilityContract(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    model_id: str = Field(min_length=1, max_length=120)
    model_version: str = Field(min_length=1, max_length=120)
    domain: Domain
    crop_scope: Scope = "unknown"
    supported_crop_species: tuple[str, ...] = Field(default=(), max_length=MAX_SUPPORTED_SCOPE_VALUES)
    climate_scope: Scope = "unknown"
    supported_climate_zones: tuple[str, ...] = Field(default=(), max_length=MAX_SUPPORTED_SCOPE_VALUES)
    equipment_scope: Scope = "unknown"
    supported_equipment_classes: tuple[EquipmentClass, ...] = Field(default=(), max_length=MAX_SUPPORTED_SCOPE_VALUES)
    minimum_land_area_m2: float | None = Field(default=None, gt=0, le=MAX_MODEL_AREA_M2, allow_inf_nan=False)
    maximum_land_area_m2: float | None = Field(default=None, gt=0, le=MAX_MODEL_AREA_M2, allow_inf_nan=False)
    required_features: tuple[FeatureRequirement, ...] = Field(default=(), max_length=MAX_FEATURE_REQUIREMENTS)
    lifecycle: Lifecycle = "research"
    validation_record_reference: str | None = Field(default=None, max_length=240)

    @field_validator("supported_crop_species", "supported_climate_zones", mode="before")
    @classmethod
    def normalize_scope_values(cls, values, info):
        return _normalize_string_tuple(values, info.field_name)

    @field_validator("supported_equipment_classes", mode="before")
    @classmethod
    def normalize_supported_equipment_classes(cls, values):
        return tuple(value.casefold() for value in _normalize_string_tuple(values, "supported equipment classes"))

    @model_validator(mode="after")
    def validate_envelope(self) -> "ModelApplicabilityContract":
        if self.crop_scope == "restricted" and not self.supported_crop_species:
            raise ValueError("restricted crop scope requires supported_crop_species")
        if self.climate_scope == "restricted" and not self.supported_climate_zones:
            raise ValueError("restricted climate scope requires supported_climate_zones")
        if self.equipment_scope == "restricted" and not self.supported_equipment_classes:
            raise ValueError("restricted equipment scope requires supported_equipment_classes")
        if self.minimum_land_area_m2 and self.maximum_land_area_m2:
            if self.minimum_land_area_m2 > self.maximum_land_area_m2:
                raise ValueError("minimum land area cannot exceed maximum land area")
        metrics = [item.metric for item in self.required_features]
        if len(metrics) != len(set(metrics)):
            raise ValueError("required feature metrics must be unique")
        for values, label in (
            (self.supported_crop_species, "crop species"),
            (self.supported_climate_zones, "climate zones"),
            (self.supported_equipment_classes, "equipment classes"),
        ):
            normalized = [value.casefold() for value in values]
            if len(normalized) != len(set(normalized)):
                raise ValueError(f"supported {label} must be unique")
        if self.lifecycle == "independently_validated" and not self.validation_record_reference:
            raise ValueError("independently validated models require a validation record reference")
        return self


class ClientApplicabilityContext(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    tenant_id: str = Field(min_length=1, max_length=120)
    site_id: str = Field(min_length=1, max_length=120)
    domain: Domain
    crop_species: str | None = Field(default=None, min_length=1, max_length=120)
    climate_zone: str | None = Field(default=None, min_length=1, max_length=120)
    land_area_m2: float | None = Field(default=None, gt=0, le=MAX_MODEL_AREA_M2)
    equipment_classes: tuple[EquipmentClass, ...] = Field(default=(), max_length=MAX_CONTEXT_EQUIPMENT_CLASSES)
    available_features: tuple[AvailableFeature, ...] = Field(default=(), max_length=MAX_FEATURE_REQUIREMENTS)

    @field_validator("land_area_m2", mode="before")
    @classmethod
    def finite_area(cls, value):
        if value is None:
            return value
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("land_area_m2 must be a finite number")
        try:
            finite = math.isfinite(float(value))
        except (OverflowError, TypeError, ValueError):
            finite = False
        if not finite:
            raise ValueError("land_area_m2 must be a finite number")
        return value

    @field_validator("equipment_classes", mode="before")
    @classmethod
    def normalize_equipment_classes(cls, values):
        return tuple(value.casefold() for value in _normalize_string_tuple(values, "equipment classes"))

    @model_validator(mode="after")
    def unique_available_metrics(self) -> "ClientApplicabilityContext":
        for feature in self.available_features:
            if feature.tenant_id != self.tenant_id or feature.site_id != self.site_id:
                raise ValueError("available feature tenant/site must match the applicability context")
        metrics = [item.metric for item in self.available_features]
        if len(metrics) != len(set(metrics)):
            raise ValueError("available feature metrics must be unique")
        classes = [item.casefold() for item in self.equipment_classes]
        if len(classes) != len(set(classes)):
            raise ValueError("client equipment classes must be unique")
        return self


class ApplicabilityAssessment(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    model_id: str
    model_version: str
    tenant_id: str
    site_id: str
    status: Literal[
        "not_applicable", "needs_configuration", "insufficient_data",
        "research_only", "applicable_for_review"
    ]
    recommendation: Literal["abstain", "research_only", "human_review_only"]
    reasons: tuple[str, ...]
    missing_features: tuple[str, ...] = ()
    unsupported_features: tuple[str, ...] = ()
    lifecycle: Lifecycle


def assess_model_applicability(
    model: ModelApplicabilityContract,
    context: ClientApplicabilityContext,
) -> ApplicabilityAssessment:
    """Check declared scope and evidence prerequisites; never auto-promote a model."""
    reasons: list[str] = []
    missing: list[str] = []
    unsupported: list[str] = []
    hard_mismatch = False
    needs_configuration = False
    insufficient = False

    if model.domain != context.domain:
        hard_mismatch = True
        reasons.append("client domain is outside the model domain")

    if model.crop_scope == "unknown":
        needs_configuration = True
        reasons.append("model crop applicability is not declared")
    elif model.crop_scope == "restricted":
        if context.crop_species is None:
            needs_configuration = True
            reasons.append("client crop species is required")
        elif context.crop_species.casefold() not in {v.casefold() for v in model.supported_crop_species}:
            hard_mismatch = True
            reasons.append("crop species is outside the model's declared applicability")

    if model.climate_scope == "unknown":
        needs_configuration = True
        reasons.append("model climate applicability is not declared")
    elif model.climate_scope == "restricted":
        if context.climate_zone is None:
            needs_configuration = True
            reasons.append("client climate zone is required")
        elif context.climate_zone.casefold() not in {v.casefold() for v in model.supported_climate_zones}:
            hard_mismatch = True
            reasons.append("climate zone is outside the model's declared applicability")

    if model.equipment_scope == "unknown":
        needs_configuration = True
        reasons.append("model equipment applicability is not declared")
    elif model.equipment_scope == "restricted":
        if not context.equipment_classes:
            needs_configuration = True
            reasons.append("client equipment classes are required")
        else:
            supported_equipment = {value.casefold() for value in model.supported_equipment_classes}
            unsupported_equipment = sorted(
                value for value in context.equipment_classes if value.casefold() not in supported_equipment
            )
            if unsupported_equipment:
                hard_mismatch = True
                reasons.append("client equipment classes exceed the model's declared applicability")

    if model.minimum_land_area_m2 is not None or model.maximum_land_area_m2 is not None:
        if context.land_area_m2 is None:
            needs_configuration = True
            reasons.append("client land area is required by the model applicability envelope")
        elif model.minimum_land_area_m2 is not None and context.land_area_m2 < model.minimum_land_area_m2:
            hard_mismatch = True
            reasons.append("client land area is below the model applicability envelope")
        elif model.maximum_land_area_m2 is not None and context.land_area_m2 > model.maximum_land_area_m2:
            hard_mismatch = True
            reasons.append("client land area exceeds the model applicability envelope")

    available = {item.metric: item for item in context.available_features}
    for requirement in model.required_features:
        feature = available.get(requirement.metric)
        if feature is None:
            missing.append(requirement.metric)
            continue
        if feature.unit not in requirement.accepted_units:
            unsupported.append(f"{requirement.metric}:unit={feature.unit}")
        if feature.evidence_class not in requirement.accepted_evidence_classes:
            unsupported.append(f"{requirement.metric}:evidence={feature.evidence_class}")

    if missing:
        insufficient = True
        reasons.append("one or more required model inputs are missing")
    if unsupported:
        needs_configuration = True
        reasons.append("one or more model inputs have unsupported units or evidence classes")

    if hard_mismatch:
        status = "not_applicable"
        recommendation = "abstain"
    elif needs_configuration:
        status = "needs_configuration"
        recommendation = "abstain"
    elif insufficient:
        status = "insufficient_data"
        recommendation = "abstain"
    elif model.lifecycle != "independently_validated":
        status = "research_only"
        recommendation = "research_only"
        reasons.append("model has not completed independent validation")
    else:
        status = "applicable_for_review"
        recommendation = "human_review_only"
        reasons.append("scope checks passed; human review remains mandatory")

    return ApplicabilityAssessment(
        model_id=model.model_id,
        model_version=model.model_version,
        tenant_id=context.tenant_id,
        site_id=context.site_id,
        status=status,
        recommendation=recommendation,
        reasons=tuple(reasons),
        missing_features=tuple(missing),
        unsupported_features=tuple(unsupported),
        lifecycle=model.lifecycle,
    )
