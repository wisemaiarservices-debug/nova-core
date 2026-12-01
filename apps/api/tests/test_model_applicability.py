import pytest
from pydantic import ValidationError

from apps.api.services.model_applicability import (
    AvailableFeature,
    ClientApplicabilityContext,
    FeatureRequirement,
    ModelApplicabilityContract,
    assess_model_applicability,
)


def _model(**overrides):
    values = {
        "model_id": "neoagro-irrigation-screen-v1",
        "model_version": "1.0.0",
        "domain": "agriculture",
        "crop_scope": "restricted",
        "supported_crop_species": ("tomato", "wheat"),
        "climate_scope": "restricted",
        "supported_climate_zones": ("arid", "semi_arid"),
        "equipment_scope": "restricted",
        "supported_equipment_classes": ("sensor", "weather_station"),
        "minimum_land_area_m2": 1000,
        "maximum_land_area_m2": 500_000,
        "required_features": (
            FeatureRequirement(
                metric="soil.moisture",
                accepted_units=("% VWC",),
                accepted_evidence_classes=("field_observation",),
            ),
        ),
        "lifecycle": "independently_validated",
        "validation_record_reference": "validation-report-001",
    }
    values.update(overrides)
    return ModelApplicabilityContract(**values)


def _context(**overrides):
    values = {
        "tenant_id": "tenant-1",
        "site_id": "site-1",
        "domain": "agriculture",
        "crop_species": "tomato",
        "climate_zone": "arid",
        "land_area_m2": 10_000,
        "equipment_classes": ("sensor", "weather_station"),
        "available_features": (
            AvailableFeature(
                tenant_id="tenant-1",
                site_id="site-1",
                metric="soil.moisture",
                unit="% VWC",
                evidence_class="field_observation",
                evidence_reference="field-observation-001",
            ),
        ),
    }
    values.update(overrides)
    return ClientApplicabilityContext(**values)


def test_independently_validated_model_still_requires_human_review():
    result = assess_model_applicability(_model(), _context())
    assert result.status == "applicable_for_review"
    assert result.recommendation == "human_review_only"


def test_unknown_crop_climate_or_equipment_scope_abstains():
    result = assess_model_applicability(
        _model(crop_scope="unknown", climate_scope="unknown", equipment_scope="unknown"),
        _context(),
    )
    assert result.status == "needs_configuration"
    assert result.recommendation == "abstain"


@pytest.mark.parametrize(
    ("context", "reason"),
    [
        ({"crop_species": "rice"}, "crop species"),
        ({"climate_zone": "tropical"}, "climate zone"),
        ({"land_area_m2": 600_000}, "land area exceeds"),
        ({"domain": "energy"}, "outside the model domain"),
        ({"equipment_classes": ("inverter",)}, "equipment classes"),
    ],
)
def test_out_of_scope_client_profile_abstains(context, reason):
    result = assess_model_applicability(_model(), _context(**context))
    assert result.status == "not_applicable"
    assert result.recommendation == "abstain"
    assert any(reason in item for item in result.reasons)


def test_missing_features_and_wrong_units_or_evidence_abstain():
    missing = assess_model_applicability(_model(), _context(available_features=()))
    assert missing.status == "insufficient_data"
    assert missing.missing_features == ("soil.moisture",)

    wrong = assess_model_applicability(
        _model(),
        _context(available_features=(
            AvailableFeature(
                tenant_id="tenant-1",
                site_id="site-1",
                metric="soil.moisture",
                unit="fraction",
                evidence_class="satellite_derived",
                evidence_reference="satellite-input-001",
            ),
        )),
    )
    assert wrong.status == "needs_configuration"
    assert len(wrong.unsupported_features) == 2


def test_research_model_never_becomes_applicable_for_review():
    model = _model(lifecycle="research", validation_record_reference=None)
    result = assess_model_applicability(model, _context())
    assert result.status == "research_only"
    assert result.recommendation == "research_only"


def test_independent_validation_requires_a_report_reference():
    with pytest.raises(ValidationError, match="validation record"):
        _model(validation_record_reference=None)


def test_invalid_scope_and_area_ranges_are_rejected():
    with pytest.raises(ValidationError, match="requires supported_crop_species"):
        _model(supported_crop_species=())
    with pytest.raises(ValidationError, match="minimum land area"):
        _model(minimum_land_area_m2=500_000, maximum_land_area_m2=1000)


def test_duplicate_context_features_and_nonfinite_area_are_rejected():
    feature = AvailableFeature(tenant_id="tenant-1", site_id="site-1", metric="soil.moisture", unit="% VWC", evidence_class="field_observation", evidence_reference="field-observation-001")
    with pytest.raises(ValidationError, match="unique"):
        _context(available_features=(feature, feature))
    with pytest.raises(ValidationError):
        _context(land_area_m2=float("inf"))


def test_restricted_equipment_scope_requires_client_equipment_metadata():
    result = assess_model_applicability(_model(), _context(equipment_classes=()))
    assert result.status == "needs_configuration"
    assert result.recommendation == "abstain"
    assert any("equipment classes are required" in reason for reason in result.reasons)


def test_available_features_require_evidence_reference_and_exact_tenant_site():
    with pytest.raises(ValidationError):
        AvailableFeature(
            tenant_id="tenant-1",
            site_id="site-1",
            metric="soil.moisture",
            unit="% VWC",
            evidence_class="field_observation",
        )
    feature = AvailableFeature(
        tenant_id="tenant-2",
        site_id="site-1",
        metric="soil.moisture",
        unit="% VWC",
        evidence_class="field_observation",
        evidence_reference="field-observation-002",
    )
    with pytest.raises(ValidationError, match="tenant/site"):
        _context(available_features=(feature,))


def test_applicability_scope_values_remain_bounded_and_unique_after_feature_scoping():
    with pytest.raises(ValidationError, match="supported crop species must be unique"):
        _model(supported_crop_species=("tomato", "TOMATO"))
    with pytest.raises(ValidationError):
        _model(supported_crop_species=tuple(f"crop-{index}" for index in range(201)))


def test_context_equipment_classes_match_vendor_neutral_registry_values():
    result = assess_model_applicability(
        _model(supported_equipment_classes=("sensor",)),
        _context(equipment_classes=("SENSOR",)),
    )
    assert result.status == "applicable_for_review"
    with pytest.raises(ValidationError):
        _context(equipment_classes=("soil_moisture_sensor",))


def test_context_area_rejects_oversized_integer_without_overflow():
    with pytest.raises(ValidationError, match="finite number"):
        _context(land_area_m2=10**10000)


def test_model_and_context_trim_and_normalize_scope_identifiers():
    model = _model(supported_equipment_classes=(" Sensor ", "WEATHER_STATION"))
    context = _context(equipment_classes=("SENSOR", " weather_station "))
    result = assess_model_applicability(model, context)
    assert result.status == "applicable_for_review"
    assert model.supported_equipment_classes == ("sensor", "weather_station")
    assert context.equipment_classes == ("sensor", "weather_station")



def test_scope_lists_reject_empty_values_after_whitespace_normalization():
    with pytest.raises(ValidationError, match="cannot contain blank or non-string values"):
        _model(supported_crop_species=("   ",))
    with pytest.raises(ValidationError, match="accepted units cannot contain blank or non-string values"):
        FeatureRequirement(
            metric="soil.moisture",
            accepted_units=(" ",),
            accepted_evidence_classes=("field_observation",),
        )


def test_feature_units_are_trimmed_and_malformed_collections_are_rejected():
    requirement = FeatureRequirement(
        metric="soil.moisture",
        accepted_units=[" % VWC "],
        accepted_evidence_classes=["field_observation"],
    )
    assert requirement.accepted_units == ("% VWC",)
    feature = AvailableFeature(tenant_id="tenant-1", site_id="site-1", metric="soil.moisture", unit=" % VWC ", evidence_class="field_observation", evidence_reference="field-observation-001")
    assert feature.unit == "% VWC"
    with pytest.raises(ValidationError, match="accepted units must be an array"):
        FeatureRequirement(metric="soil.moisture", accepted_units="% VWC", accepted_evidence_classes=("field_observation",))
    with pytest.raises(ValidationError, match="accepted units cannot contain"):
        FeatureRequirement(metric="soil.moisture", accepted_units=(" ",), accepted_evidence_classes=("field_observation",))
    with pytest.raises(ValidationError, match="feature unit"):
        AvailableFeature(tenant_id="tenant-1", site_id="site-1", metric="soil.moisture", unit=" ", evidence_class="field_observation", evidence_reference="field-observation-002")


def test_scope_collections_reject_non_arrays_and_non_string_members():
    with pytest.raises(ValidationError, match="supported_crop_species must be an array"):
        _model(supported_crop_species="tomato")
    with pytest.raises(ValidationError, match="supported_crop_species cannot contain"):
        _model(supported_crop_species=("tomato", 7))
    with pytest.raises(ValidationError, match="equipment classes must be an array"):
        _context(equipment_classes="sensor")
    with pytest.raises(ValidationError, match="equipment classes cannot contain"):
        _context(equipment_classes=("sensor", None))


def test_crop_and_climate_scope_values_are_trimmed():
    model = _model(supported_crop_species=(" Tomato ",), supported_climate_zones=(" ARID ",))
    context = _context(crop_species="tomato", climate_zone="arid")
    result = assess_model_applicability(model, context)
    assert result.status == "applicable_for_review"
    assert model.supported_crop_species == ("Tomato",)
    assert model.supported_climate_zones == ("ARID",)

def test_model_and_client_land_area_envelopes_are_finite_positive_and_bounded():
    with pytest.raises(ValidationError):
        _model(minimum_land_area_m2=1_000_000_000_000_001)
    with pytest.raises(ValidationError):
        _model(maximum_land_area_m2=1_000_000_000_000_001)
    with pytest.raises(ValidationError):
        _context(land_area_m2=1_000_000_000_000_001)


@pytest.mark.parametrize("field", ["crop_species", "climate_zone"])
def test_optional_scope_identifiers_reject_blank_values(field):
    with pytest.raises(ValidationError):
        _context(**{field: "   "})
