# Trusted evidence to model applicability bridge — V1 contract

## Decision

Keep `apps/api/services/model_applicability.py` as the one authoritative applicability evaluator. Keep `apps/tenant-api/src/trusted-evidence-resolution.mjs` as the authority for resolving persisted evidence, lifecycle approvals, rights, calibration, identity links, retention and exact tenant/site scope.

Do not duplicate the Python evaluator in JavaScript. Do not treat an observation ID, evidence reference, source label, caller-provided `AvailableFeature`, or classification request body as proof of trusted evidence.

The existing `client_capability_assessment.py` adapter is an in-memory composition layer. Its current `available_features` argument is caller-supplied and its `evidence_reference` field is not a provenance credential. It must not be wired directly to browser input or used as the cross-service trust boundary.

## Current source facts

- The trusted resolver is implemented in the JavaScript tenant Worker and returns a minimal successful envelope only after its persisted evidence, capability, approved classification, rights, verification, retention, identity-link and (when required) calibration checks.
- Its success envelope includes tenant/site/observation identity, metric, unit, evidence class, classification ID/version/digest/approval event ID, source/capability references and resolver version.
- The canonical Python evaluator accepts a seven-value `EvidenceClass` vocabulary and produces abstention/human-review-gated applicability results.
- PR #436's `AvailableFeature` includes tenant/site and an evidence reference, but the reference is currently a plain string. It does not prove that the resolver ran.
- `apps/api` is a Python Worker (`worker.py`, `python_workers`); `apps/tenant-api` is a separate JavaScript Worker. The current Python Worker Wrangler config has no service binding to the tenant Worker. No such binding or live private route is assumed by this contract.
- PR #446 exposes authenticated classification lifecycle routes only. It does not expose a trusted-evidence-to-applicability assessment route.

## Required bridge

The implementation must use a private Worker-to-Worker Service Binding from the authenticated tenant API to the Python applicability service. Do not add a public browser route for raw evidence envelopes. The binding must be explicitly configured in source and verified in a preview/package test before use; absence of the binding is a fail-closed abstention/unavailable result, never a public-network fallback.

The tenant API must:
1. Resolve each requested observation through `resolveTrustedEvidence` using only the authenticated request context and persisted identity-link values.
2. Reject the entire feature set on any failed, ambiguous, cross-tenant, cross-site or unavailable resolution. Do not silently drop failed features and continue with a partial set.
3. Construct a compact, schema-versioned feature envelope from resolver output only. Include tenant ID, site ID, observation ID, metric, unit, evidence class, capability ID/version, classification ID/digest/approval event ID, resolver version, fixed purpose `analytics`, issued-at, expiry, request ID, issuer and audience.
4. Sign the canonical envelope with a dedicated server-only HMAC key shared only by the two Workers. Never place it in browser code, `VITE_*` variables, responses, logs or query strings. Do not reuse caller-controlled headers as claims.
5. Send it through the Service Binding with a fixed method and fixed internal path. The Python Worker must not be reachable as an equivalent public endpoint.

The Python applicability service must:
1. Verify the HMAC in constant time, exact issuer/audience, short expiry, request ID, schema version, fixed `analytics` purpose, bounded feature count/field lengths, exact tenant/site equality, unique metrics and the seven-value evidence-class allowlist.
2. Reject unknown fields, duplicate JSON keys, malformed canonical encodings, expired/future assertions, missing keys and ambiguous feature sets.
3. Convert only verified envelope features into `AvailableFeature` values. The plain `evidence_reference` string remains descriptive provenance; it is never the authentication mechanism.
4. Load model ID/version and the model applicability contract from a server-owned registry. Never accept a client-supplied model contract, lifecycle, validation reference, domain, crop, equipment or land-area value as authoritative. Client configuration and capability registry must be fetched/validated server-side and bound to the same tenant/site.
5. Call the existing `assess_client_capabilities` / `assess_model_applicability` path once. Preserve all current abstention semantics. A matching feature is not proof of scientific validity or cross-client generalization.
6. Return only the assessment and minimal provenance identifiers. Never return evidence document or calibration certificate bytes.

## Required tests before source approval

- HMAC tampering, wrong issuer/audience, expiry, future issue time, duplicate JSON keys, unknown fields, malformed digest, wrong schema/purpose and absent secret all fail closed.
- Cross-tenant/site feature envelopes, duplicate metrics, mixed scopes and over-limit arrays abstain.
- An untrusted browser-supplied `AvailableFeature` cannot enter the trusted assessment path.
- A valid resolver-produced envelope maps one-to-one to Python `AvailableFeature` values and invokes the existing evaluator without changing its semantics.
- Missing Service Binding does not fall back to a public URL.
- Rejected/unverified/revoked/expired/mismatched classifications never reach the evaluator.
- Evidence classification revocation after resolution is handled by resolving immediately before each assessment; do not cache trust beyond the signed envelope's short lifetime.
- Model registry lookup and client configuration/registry retrieval are tenant-scoped and server-owned.
- Worker package tests prove the Service Binding configuration is present for the intended private target; no live deployment is implied.

## Release boundary

This is an implementation contract, not a runtime capability. No public route, Service Binding, HMAC secret, model registry, remote D1 migration, Cloudflare configuration, deployment or spend is created by this document. Source implementation must remain draft until the bridge, exact-head tests and independent review pass. Operational activation still requires separately approved Access/Worker/D1/secret provisioning and a human release decision.

No inference, actuation, irrigation, energy dispatch, automated control, investment or other consequential decision authority is granted by this bridge. Output remains research/applicability screening with human review only.
