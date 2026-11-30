# Governed evidence classification and model applicability adapter

**Status:** design contract only; no runtime behavior is changed by this document.  
**Baseline:** trusted evidence resolver PR #439 at `6647f5f7f582db2c0d0e59e6433a3cd56fe1fb8d`; bounded BLOB read follow-up PR #442 is a dependent hardening change.  
**Decision:** keep all related PRs Draft until the complete authenticated path and tests are implemented.

## 1. Purpose and boundary

The model applicability contract defines a finite `EvidenceClass` vocabulary:

- `field_observation`
- `provider_observation`
- `satellite_derived`
- `reanalysis`
- `gridded_model_product`
- `model_estimate`
- `scenario_simulation`

The current trusted-evidence resolver proves tenant/site/source/capability/observation/evidence/rights/calibration lifecycle conditions, but it does not prove which one of these classes applies. Do not infer a class from `sources.provider`, `sources.source_type`, `module`, `acquisition_protocol`, a filename, or a caller-provided value. These are not an approved classification decision.

This contract is metadata governance and applicability only. It does not establish scientific validity, model performance, regulatory compliance, permission for model training, or authority to control equipment or infrastructure.

## 2. Classification must be attached to an immutable capability version

The classification decision must be scoped to the exact tenant, site, source, asset (including explicit null), source-capability ID and capability version. A later capability version must not inherit an earlier classification automatically.

Recommended persistence shape (migration design; names are provisional until reconciled against the final migration chain):

- An append-only `source_capability_evidence_classifications` record containing classification ID, tenant/site/source/asset/capability IDs, capability version, finite `evidence_class`, controlled `classification_method`, concise rationale, classifier subject, request ID and creation timestamp.
- An append-only `source_capability_evidence_classification_events` history containing classification ID, exact scope, actor subject, event type (`submitted`, `approved`, `rejected`, `revoked`), reviewed classification digest, reason where required, request ID and event timestamp.
- Reconcile against the existing capability schema before writing this migration: `source_capabilities.version` is an immutable `INTEGER` (1–1,000,000), not a text version label; capability identity/version fields are protected by `source_capability_identity_immutable` (migration 0044). The existing uniqueness rule is `(tenant_id, site_id, source_id, COALESCE(asset_id,''), module, metric, unit, version)`, so asset-null scope must be handled explicitly. Persist `capability_version INTEGER` and validate the exact capability ID + tenant/site/source/asset/version tuple in `BEFORE INSERT` triggers. A simple nullable-asset composite foreign key is insufficient because SQLite treats NULLs as non-matching; use the capability ID FK plus exact-scope trigger validation (or a non-null normalized scope key with a proven unique parent key).
- Enforce append-only UPDATE/DELETE rejection and sequential rowid insertion guards if latest-event resolution uses rowid, consistent with the existing lifecycle-event pattern.
- Approval must be a distinct authorized reviewer action. The creator must not approve their own classification. Approval records must bind the exact canonical classification digest and exact capability version.
- Revocation is terminal for that classification record. Replacement requires a new classification record and a fresh review, never an in-place edit or re-approval of a revoked record.

The finite evidence-class enum must match the canonical Python applicability contract exactly. Unknown values fail closed. No default class is allowed.

## 3. Classification method policy

Classification is a reviewed assertion about the origin and production process of a capability's observations, not merely a label for the source vendor.

- `field_observation`: direct measurements collected in the field by a sensor, instrument, laboratory or human observer, with a verified acquisition chain.
- `provider_observation`: observations supplied by an identified external provider where the underlying observation is not independently established as a direct field measurement by this platform.
- `satellite_derived`: measurements or variables derived from satellite remote-sensing data and a documented processing method.
- `reanalysis`: values from a documented reanalysis product.
- `gridded_model_product`: values from a gridded numerical model product that are not better classified as a reanalysis.
- `model_estimate`: an estimate produced by a predictive/estimation model, distinct from a scenario simulation.
- `scenario_simulation`: output produced under an explicit hypothetical scenario or simulation configuration.

Ambiguous, mixed, undocumented or conflicting origins must remain unclassified and abstain. A capability that mixes materially different origins must be split into separately governed capability versions or remain unavailable to applicability assessment. A source's provider identity alone is never sufficient proof of class.

## 4. Trusted resolver integration

Extend the resolver only after the classification lifecycle is implemented. The resolver must join:

1. the exact active capability and its immutable version;
2. exactly one classification record for that capability version;
3. the latest classification event for that record, requiring `approved`;
4. the approval digest matching the persisted classification digest;
5. the active tenant/site/source scope and the same membership, observation grant and approved dual-identity link already enforced by the resolver.

Any missing, duplicate, mismatched, pending, rejected, revoked, stale or unavailable classification must return an abstention. The returned trusted envelope may then include `evidence_class`, `classification_id`, `classification_version` (or schema version), `classification_event_id`, and `classification_sha256`. It must not return a class from an unapproved source/capability field.

Preserve existing resolver controls: fixed `analytics` purpose, bounded BLOB reads, byte-length and SHA-256 checks, effective-date windows, calibration verification, retention, active membership, resource grants and approved Access/Supabase identity linkage. Do not add `model_training` permission implicitly.

## 5. Model selection and applicability adapter

The adapter must be server-owned:

- A versioned model registry contains the only selectable `model_id` + `model_version` pairs and their immutable applicability contracts.
- A server-side selector chooses a model from a server-defined use-case/route mapping. The request must not choose arbitrary model IDs, versions, lifecycle states, requirements, domains or accepted evidence classes.
- Tenant/site context must come from authenticated route scope and persisted tenant/site/asset records. Crop, climate, land area and equipment context must come from reviewed persisted configuration. Missing required context causes abstention.
- `AvailableFeature` is generated only from successful resolver envelopes. Metric and unit come from the verified observation/capability join; `evidence_class` comes from the approved classification join. The request body must never supply these values.
- Keep one authoritative implementation of `assess_model_applicability`. The current evaluator is Python while the tenant API is JavaScript. Do not copy its rules into JS. Choose and test one explicit boundary: a versioned internal service contract to the authoritative Python evaluator, or a shared language-neutral contract plus a single authoritative evaluator. Any service boundary must authenticate the caller and bind request/response to tenant, site, request ID and contract version.
- The adapter must retain provenance for every feature: observation ID, capability ID/version, classification ID/digest, evidence document ID/digest, rights declaration ID, verification event IDs and resolver version. Provenance is internal audit metadata; do not expose raw evidence bytes or sensitive identity tokens.
- Applicability output remains `human_review_only` at most. It must never trigger actuation, operational commands, automated eligibility, model promotion or autonomous decisions.

## 6. Abstention conditions

Return a non-applicable/insufficient-data abstention when any of the following holds:

- no exact server-selected model/version exists;
- required tenant/site/domain/crop/climate/equipment/area context is absent or outside the declared model envelope;
- no successful trusted resolver result exists for a required feature;
- evidence classification is missing, unapproved, ambiguous, revoked or not bound to the exact capability version;
- feature metric/unit/evidence class is not accepted by the selected model contract;
- two observations conflict for a metric where the contract requires uniqueness;
- any membership, grant, identity-link, evidence, rights, calibration, retention or effective-window check fails;
- evaluator service/contract is unavailable, malformed or version-incompatible.

Never silently drop an unsupported required feature and then report applicability.

## 7. Required tests before route exposure

### Migration and lifecycle
- Apply the full ordered migration chain on disposable local D1.
- Reject unknown evidence classes, invalid scope, mismatched capability version, cross-tenant references, duplicate classification records where uniqueness is required, and digest mismatch.
- Reject creator self-approval and unauthorized approval/revocation.
- Reject update/delete, backdated/future/explicit rowid injection and event digest mismatch.
- Prove pending, rejected, revoked, stale and missing classifications all abstain.
- Prove replacement classification requires a new ID and independent approval.

### Resolver
- Approved class resolves only for exact capability version.
- Revoke the classification after initial success; next resolution abstains.
- Append a new capability version; old classification does not apply to it.
- Mismatch asset/source/site/tenant or classification digest; abstain.
- Preserve evidence/certificate 1 MiB SQL pre-read bounds, byte length and digest verification.
- Preserve dual-identity link, membership, site and observation grants.
- Include calibration-required and non-calibration paths.

### Applicability
- Client cannot supply or override model ID/version, domain, required features, available features, evidence class, feature metric or unit.
- Server selector returns only registry entries.
- Trusted feature passes only with exact approved evidence class, metric and unit.
- Unsupported class/unit, missing required feature, duplicate/conflicting feature and missing persisted context abstain.
- Evaluator timeout, malformed response, mismatched tenant/site/request ID or contract version abstains.
- No inference/control side effect is possible.

## 8. Release gates

This design does not authorize merge, deployment, remote migration, D1 provisioning, Access configuration, secret changes or paid resources. Before any release:

1. Reconcile the proposed schema with the current complete migration chain and source-capability lifecycle.
2. Implement and validate the classification lifecycle and resolver join on disposable local D1.
3. Implement the server-owned model registry/selector and authoritative evaluator boundary.
4. Pass exact-head CI and private Worker packaging checks.
5. Verify Access, D1, identity bootstrap/link lifecycle, secrets, migration target and rollback/restore plan independently.
6. Obtain explicit human release approval.

**Current decision: continue source-level design and disposable local testing only; keep PRs #311, #360, #439 and #442 Draft/unmerged.**
