# Authoritative model and client-configuration registry contract

**Status:** design contract only. This document does not add runtime routes, D1 tables, model records, credentials, or deployment configuration.

## 1. Purpose and current gap

The canonical applicability evaluator in `apps/api/services/model_applicability.py` accepts validated `ModelApplicabilityContract` and `ClientApplicabilityContext` objects. The resolver-to-evaluator bridge can now construct a tenant/site-scoped `AvailableFeature` only from a successfully verified trusted-evidence envelope.

That is not yet a production assessment path. The current model contract and client/site configuration contracts are validation objects, not authoritative persisted registries. `experiment_registry.py` stores no model registry and explicitly validates experiment manifests rather than deployment model definitions. Accepting a model contract, client profile, equipment list, domain, or lifecycle directly from an assessment caller would let that caller choose the policy being evaluated.

The next implementation must resolve all assessment inputs from server-owned, persisted, versioned records. No caller-supplied model contract or client configuration may be treated as authoritative.

## 2. Security and authority invariants

1. The authenticated tenant/site scope comes only from the existing verified gateway and tenant-API identity path. Request JSON cannot select or override actor, tenant, site, source, capability, or evidence provenance.
2. The model identity is a server-owned registry key plus immutable version. The caller may request a model ID/version only as a selector; the server must resolve it from the registry and enforce publication state and domain.
3. Model definitions and their applicability constraints are immutable once registered. Corrections create a new version; existing versions are not updated in place.
4. Client/site/equipment configuration is loaded from persisted tenant/site records and a specific immutable configuration revision. Caller-supplied profile fields are never merged into trusted context.
5. Configuration revisions must preserve provenance, actor, source, review state, effective interval, and digest. A missing, stale, ambiguous, unapproved, or cross-tenant revision yields abstention.
6. Trusted evidence features are accepted only through `VerifiedTrustedEvidenceEnvelope`; schema-valid dictionaries and caller-provided `AvailableFeature` objects are not proof.
7. Assessment purpose remains server-fixed to `analytics`. No route parameter or registry field can promote evidence to `model_training`, operational control, or autonomous execution.
8. Applicability outcomes remain advisory/research-only until a separately governed release process exists. An applicability result never grants device, infrastructure, or financial authority.
9. Registry reads fail closed on database errors, duplicate active versions, conflicting lifecycle events, or incomplete provenance.
10. No public route or direct browser-to-D1/Supabase access is introduced. The eventual path remains authenticated gateway → private tenant API → private assessment service.

## 3. Server-owned model registry

The registry must represent the canonical fields required by `ModelApplicabilityContract`, including:

- immutable `model_id` and positive integer `model_version`;
- domain and exact supported crop/climate/equipment scope;
- minimum/maximum land-area bounds;
- required feature metrics, accepted units, and accepted evidence classes;
- lifecycle and independent validation-record reference;
- canonical schema version, canonical JSON digest, creator, creation time, and source-control/build provenance.

The persisted payload must be validated by the same canonical Pydantic contract used by the evaluator. The digest is computed server-side over deterministic canonical JSON; callers cannot submit the digest as proof. Registry identity is unique on `(model_id, model_version)`. A version's payload and digest are immutable.

A separate append-only lifecycle event stream governs `draft`, `submitted`, `approved`, `rejected`, `suspended`, and `retired` transitions. Only an explicitly authorized registry steward may create a model version. Approval requires an independent reviewer with an active, narrowly scoped registry-review assignment; the creator cannot approve their own version. Suspension and retirement are terminal for new assessments; historical records remain readable for audit. An approved model is not thereby certified for production control.

Do not store executable Python, arbitrary SQL, URLs to fetch code, or unbounded plugin instructions in a model record. The registry stores declarative constraints only. The evaluator remains trusted application code.

## 4. Tenant/site configuration registry

First inspect and reuse the existing tenant/site configuration and history schema. Do not create a competing source of truth or duplicate tenant/site identity tables.

The implementation must resolve one authoritative, immutable configuration revision for the authenticated tenant and site. The revision must bind:
- tenant ID and site ID;
- configuration schema/version;
- normalized client domain;
- crop and climate context, where known;
- land area in canonical square metres, where known;
- equipment classes derived from persisted, authorized asset/equipment records;
- provenance and source record IDs for every populated field;
- canonical payload digest and effective interval;
- review/approval state where the underlying data requires independent review.

Unknown values remain unknown. Do not infer crop, climate, equipment, calibration, installation, connectivity, or operating status from a display label or model name. Equipment declarations alone do not establish physical identity, installation, calibration, or live connectivity. Calibration-dependent evidence continues to be governed by the trusted evidence resolver.

If the existing configuration history cannot provide immutable snapshots and provenance, add a narrowly scoped append-only revision layer that references existing canonical tenant/site/assets rather than copying their identity. The design must specify how corrections supersede prior revisions without mutating them and how overlapping active revisions are rejected.

## 5. Assessment request and execution contract

The future private assessment request may contain only:
- a model ID and optional exact version selector;
- an idempotency/request ID;
- a bounded set of trusted evidence references only if the existing resolver request contract requires them.

It must not accept a model contract, lifecycle, tenant/site identity, client profile, crop/climate, land area, equipment classes, evidence class, rights state, or assessment purpose from the caller.

The server must:
1. authenticate the user through the existing tenant gateway and dual-identity linkage;
2. resolve active membership and site-read authorization;
3. resolve exactly one approved model version from the server-owned registry;
4. resolve exactly one current approved configuration revision for that tenant/site;
5. resolve each required evidence feature through the trusted evidence resolver and verify its signed envelope;
6. construct `ClientApplicabilityContext` exclusively from those resolved server-side records;
7. call the canonical `assess_model_applicability` evaluator;
8. persist a bounded, immutable assessment record with exact model/configuration/evidence digests, evaluator version, outcome, abstentions, and request provenance;
9. return only the bounded advisory result.

If any required input is absent, ambiguous, expired, revoked, out of scope, or unavailable, return a non-authoritative abstention/review result. Never substitute caller-supplied values or silently fall back to an older configuration.

## 6. Persistence and transaction requirements

Before writing migrations, map the existing schema and triggers for:
- tenant/site configuration history;
- tenant assets and equipment registrations;
- registry reviewer assignments and membership revocation;
- audit events and request IDs;
- source capability/evidence classification lifecycle;
- ordered migration dependencies and migration test harness.

New registry tables must use tenant-scoped foreign keys where applicable, restrictive deletes, bounded fields, canonical digest checks, append-only update/delete guards, and explicit latest-event ordering. Do not rely on timestamps alone for lifecycle ordering where the established schema uses rowid/event sequencing.

Creation, submission, approval/rejection, suspension/retirement, audit event, and idempotency ledger writes must be atomic D1 batches. Exact retries replay the original response; reuse of an idempotency key with a different canonical request conflicts. Independent-review, active-membership, and grant checks must be enforced both in the authenticated service and database trigger layer.

## 7. Required test matrix

### Model registry
- exact model/version resolution and immutable payload/digest;
- duplicate version rejection;
- invalid canonical model contract rejection;
- creator self-approval rejection;
- reviewer assignment, membership, and scope revocation;
- rejected/suspended/retired version cannot be selected;
- conflicting or missing latest lifecycle event abstains;
- idempotent create/review and conflicting idempotency payload;
- cross-domain and unsupported-version selection fail closed.

### Configuration registry
- tenant/site composite scope enforcement;
- cross-tenant and cross-site joins rejected;
- immutable revision/digest and effective-interval behavior;
- overlapping current revisions rejected;
- missing/unknown fields remain unknown;
- caller-supplied profile/equipment fields ignored or rejected;
- inactive/revoked asset and stale configuration not treated as current;
- configuration provenance and review state preserved.

### Assessment path
- verified evidence envelope only;
- wrong issuer/audience, expired envelope, altered HMAC, wrong tenant/site, wrong model/config revision rejected;
- no caller-controlled purpose, lifecycle, evidence class, or client context;
- required-feature absence and resolver abstention remain abstentions;
- exact model/config/evidence digests persisted;
- replay/idempotency and audit atomicity;
- no public route or browser credential path;
- human-review-only outcome does not enable control or deployment.

## 8. Delivery sequence and release gates

1. Complete a read-only schema inventory and write a crosswalk to existing site-configuration history and asset/equipment records.
2. Implement and test the immutable server-owned model registry.
3. Implement the minimal configuration-revision resolver by reusing existing canonical records.
4. Implement a private assessment orchestration service that resolves records and invokes the existing verifier/evaluator. Keep it inaccessible from public routes.
5. Add gateway allowlisting and private service binding only after route, identity, and fail-closed tests are complete.
6. Provision no remote D1, Access app, secrets, Worker, or deployment until a separately reviewed operational release plan and human approval exist.

## 9. Explicit non-goals

This contract does not authorize production model recommendations, automated irrigation/energy/device control, model training, data-rights expansion, public APIs, direct client-supplied applicability contracts, remote migrations, new paid infrastructure, or production deployment.
